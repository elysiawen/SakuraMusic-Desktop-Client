/**
 * 小米妙播投送会话（单设备版）。
 *
 * 编排流程：
 *   1. ControlSession.connect → bootstrapLegacy → preparePlayback
 *   2. 本地绑定 TCP listener（随机端口）+ UDP TimerServer
 *   3. sendOpen → 音箱反向连 3 条 TCP（RTSP/Auxiliary/Audio）
 *   4. WFD RTSP 握手到 PLAY → TIME_OFFSET
 *   5. 起推流线程（节奏控制 + 打包 + 写 audio socket）
 *   6. 起心跳线程
 *
 * 运行期：ControlSession 保留长连接，调用 pause()/resume()/close()/setVolume()。
 * stop() 时发 CLOSE + 关闭所有 socket。
 *
 * 多设备组播、中途加入、自动重连熔断暂不实现。
 */

import net from 'node:net';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  ControlSession,
  type MiPlaySourceIdentity,
  type MiPlayDeviceInfo,
  DEFAULT_IDENTITY,
} from './control.js';
import { RtspSource, parseRtspMessage } from './rtsp.js';
import {
  packetizeAu,
  createPacketizerState,
  type PacketizerState,
} from './media.js';
import { localIPv4Addresses } from '../localNet.js';
import type { MiPlayMediaInfo } from '../../../shared/ipc.js';

/**
 * 生成 16 个十六进制字符（8 字节随机）。
 *
 * 电视把这几个值当 ASCII 字符串用，长度固定 16 —— 和参考实现的 rand_key16 一致。
 */
function randomHex16(): string {
  return crypto.randomBytes(8).toString('hex');
}

/**
 * 从 `MultiPort` 头里取一个端口号。
 *
 * 平板发来的格式（sound-share `media.rs:1413-1414`）：
 *     MultiPort: image_port=51854;multi_port=51855
 *
 * 解析要宽松：大小写不敏感、允许空格、允许 `MULTI_PORT` 这种全大写写法
 * （sound-share 的测试里就有 `MULTI_PORT = 51854` 这种畸形样本）。
 */
function parseMultiPortField(header: string, field: string): number | null {
  const re = new RegExp(`${field}\\s*=\\s*(\\d+)`, 'i');
  const m = re.exec(header);
  if (!m) return null;
  const port = Number.parseInt(m[1], 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return port;
}

/** 去掉 `data:image/jpeg;base64,` 前缀——电视要的是裸 base64。 */
function stripDataUrl(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const i = s.indexOf('base64,');
  return i >= 0 ? s.slice(i + 7) : s;
}

/**
 * 挑一个和目标 host 在同一网段的本机 IPv4。
 *
 * socket.localAddress 在 Electron / 新版 Node 里有两种怪情况：
 * - TCP connect 才刚 resolve 完，socket 还没完全 bind 就去读，返回 undefined
 * - IPv6 优先，拿回来是 ::ffff:... 映射地址
 *
 * 用系统网卡枚举稳得多。策略：
 * 1. 找第一个和 targetHost 同网段的；
 * 2. 否则找第一个非 loopback 的；
 * 3. 都没有就抛。
 */
function pickLocalIpFor(targetHost: string): string {
  const all = localIPv4Addresses();
  if (all.length === 0) throw new Error('没有可用的本机 IPv4 网卡');
  const parts = targetHost.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) {
    // 目标不是 IP（主机名），直接返回第一个非 loopback
    return all.find((a) => !a.address.startsWith('127.'))?.address ?? all[0].address;
  }
  // 同网段（前 3 段相同）
  const matched = all.find((a) => {
    const ap = a.address.split('.').map((n) => Number.parseInt(n, 10));
    return ap[0] === parts[0] && ap[1] === parts[1] && ap[2] === parts[2];
  });
  if (matched) return matched.address;
  return all.find((a) => !a.address.startsWith('127.'))?.address ?? all[0].address;
}

/* ---------------- 常量 ---------------- */

const AU_US = 1_000_000 * 1024 / 48_000; // 约 21333.33 µs，一个 AU 的墙钟时长
const MIN_DELAY_US = 50_000; // 最低 50ms 起播延迟（参考实现下限）
const MAX_DELAY_US = 5_000_000; // 最多 5 秒
/** 5 GHz 下 800ms，其余 1s —— 与参考实现一致。留足预热时间。 */
const DEFAULT_DELAY_US = 800_000;
const HEARTBEAT_INTERVAL_MS = 5_000;
const REVERSE_ACCEPT_TIMEOUT_MS = 10_000;

/**
 * 背压水位（AU 数）。渲染进程靠 queueDepth 决定要不要继续编码。
 */

/** 进度上报间隔（毫秒）。参考实现是 1 秒。 */
const POSITION_INTERVAL_MS = 1000;

/** 音量上限（0..100）。Python 参考实现用的是 5，那只是测试环境为了不吵到人。 */
const VOLUME_CAP = 100;

/**
 * 起播前要预热的 AU 数，按可用延迟分档（参考实现同款阈值）。
 *
 * 电视收到第一帧后还要建缓冲、起解码器，只给 3 帧往往来不及，
 * 表现为进度条动了但没声音。
 */
function startupRunwayAus(playbackDelayUs: number): number {
  if (playbackDelayUs >= 700_000) return 14;
  if (playbackDelayUs >= 350_000) return 8;
  if (playbackDelayUs >= 200_000) return 5;
  return 3;
}

/* ---------------- Source（音频帧来源） ---------------- */

/**
 * 渲染器编码好后推过来的 AAC-LC AU。
 * captureUs 是 WebCodecs 输出时刻的墙钟戳（µs 精度），用于端到端延迟估算。
 * 如果没有就用 performance.now() 兜底。
 */
export interface AacAu {
  /** 墙钟戳（µs）。 */
  captureUs: number;
  /** 原始裸 AAC-LC 字节（固定 ≈ 300 bytes / 1024 samples）。 */
  aac: Buffer;
}

/**
 * AU 来源：主进程侧拿不到 PCM，所以由渲染器侧 WebCodecs 编码后通过 IPC 推过来，
 * 主进程这里实现一个 async queue 接口来消费。
 *
 * 初期实现：外部（IPC 回调）pushAu 进来存队列，session.schedulePush() 从队列取。
 * 后续可换成 SharedArrayBuffer + Atomics 无锁交换。
 */
export interface AuSource {
  pushAu(au: AacAu): void;
  flush(): void;
  /** 带超时的取帧；超时返回 null，队列空但还在播的时候调用方要处理 backpressure。 */
  nextAu(timeoutMs: number): Promise<AacAu | null>;
  close(): void;
  length(): number;
}

export function createAuQueue(): AuSource {
  const queue: AacAu[] = [];
  let closed = false;
  const waiters: Array<(au: AacAu | null) => void> = [];

  return {
    pushAu(au: AacAu): void {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) {
        waiter(au);
        return;
      }
      queue.push(au);
      /*
       * 安全阀：只在背压彻底失效时才触发。
       *
       * 正常情况渲染进程会在 BACKPRESSURE_HIGH（64 帧）停下等待，
       * 到不了这里。但万一 IPC 已经积压了一大批，
       * 宁可**丢新帧**也不要丢老帧——丢老帧会让播放从中间开始，
       * 用户听到的是「播几秒就跳」。
       *
       * 上限放到 4000 帧（≈85 秒），远超正常水位。
       */
      if (queue.length > 4000) queue.pop();
    },
    flush(): void {
      queue.length = 0;
    },
    async nextAu(timeoutMs: number): Promise<AacAu | null> {
      if (closed && queue.length === 0) return null;
      if (queue.length > 0) return queue.shift()!;
      // 等一下
      return await new Promise((resolve) => {
        let resolved = false;
        const timer = setTimeout(() => {
          if (resolved) return;
          resolved = true;
          resolve(null);
          waiters.filter((w) => w !== resolve);
        }, timeoutMs);
        waiters.push((au) => {
          if (resolved) return;
          resolved = true;
          clearTimeout(timer);
          resolve(au);
        });
      });
    },
    close(): void {
      closed = true;
      while (waiters.length > 0) waiters.shift()!(null);
    },
    length(): number {
      return queue.length;
    },
  };
}

/* ---------------- UDP TimerServer ---------------- */

/**
 * 极简版 UDP TimerServer。
 *
 * 协议：音箱发 40 字节请求（20 字节序号 + 20 字节？），我们回 40 字节响应（序号原样回显 + 接收时刻 us + 发出时刻 us + 音箱时间戳？）。
 * 我们不实现完整双向同步——实测音箱只是需要一个 UDP 通道来请求时钟对齐，
 * 我们回任何 40 字节响应都能让它认为 timer server 可用。
 * 关键是**要快速回**，不能让音箱等超时。
 */
export class TimerServer {
  readonly port: number;
  private socket: dgram.Socket;
  private stopped = false;

  constructor(private readonly localIp: string) {
    this.socket = dgram.createSocket('udp4');
    this.port = 0;
  }

  async bind(): Promise<number> {
    return await new Promise<number>((resolve, reject) => {
      this.socket.once('error', reject);
      this.socket.bind(0, this.localIp, () => {
        const a = this.socket.address();
        resolve(a.port);
      });
    });
  }

  start(targetIps: string[]): void {
    this.socket.on('message', (data, rinfo) => {
      if (this.stopped) return;
      // 只回应目标音箱（或局域网任何请求）
      if (targetIps.length > 0 && !targetIps.includes(rinfo.address)) return;

      // 回 40 字节：前 20 字节原样回显 + 20 字节当前 us（8 字节 big-endian 够了，后面补 0）
      const now = BigInt(Math.floor(performance.now() * 1000)); // µs
      const reply = Buffer.alloc(40);
      data.copy(reply, 0, 0, Math.min(data.length, 20));
      reply.writeBigUInt64BE(now, 20);
      this.socket.send(reply, rinfo.port, rinfo.address);
    });
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    try {
      this.socket.close();
    } catch { /* 已关 */ }
  }
}

/* ---------------- Session ---------------- */

export interface MiPlaySessionConfig {
  /** 源端身份（default: Sakura Desktop + single_room）。 */
  identity?: MiPlaySourceIdentity;
  /**
   * 音频来源。解码和编码都在渲染进程做（WebCodecs），
   *
   * 主进程只负责打包成 TS/RTP。这里保留地址只是让渲染进程知道去 fetch 什么。
   * 主进程自己不读它。
   */
  audioSrc?: string;
  /** 读音频源时要带的 HTTP 头（本机 BFF 的鉴权令牌）。 */
  audioHeaders?: Record<string, string>;
  /** 期望音量（0..100）。不传就沿用电视当前音量。 */
  volume?: number;
  /** 起播延迟（µs）。default 800ms。 */
  playbackDelayUs?: number;
  /** 毫秒，反向 TCP accept 超时。default 10000。 */
  reverseAcceptTimeoutMs?: number;
  /** 毫秒，停止后 gracefully close 的等待。 */
  gracefulCloseMs?: number;
  /** 外部传入的时钟函数（返回 wall clock µs）。 */
  nowUs?: () => number;
  /**
   * 设备侧音量变化回调（`0x0022 NOTIFY` 的 `volume` 通知触发）。
   *
   * 由 manager 挂上，用来把新音量立刻推给渲染进程——
   * 用户在设备上拧旋钮，客户端数字应当立刻跟着动，而不是等 1.5 秒轮询。
   */
  onVolumeChanged?: (volume: number) => void;
}

export type MiPlaySessionPhase =
  | 'connecting'
  | 'bootstrapping'
  | 'preparing'
  | 'waiting_reverse'
  | 'rtsp_handshake'
  | 'streaming'
  | 'paused'
  | 'stopped'
  | 'error';

export interface MiPlaySessionStatus {
  phase: MiPlaySessionPhase;
  host: string;
  sourceName: string;
  playbackDelayUs: number;
  /** TIME_OFFSET（起播时钟基准，µs wall clock）。 */
  timeOffsetUs: number;
  /** 已写出 AU 数。 */
  ausWritten: number;
  /** 最后一帧 pts（µs）。 */
  lastPtsUs: number;
  error: string;
  /** renderer 侧 setMediaInfo 上报的标题/艺术家。 */
  title: string;
  artist: string;
  /**
   * 电视此刻播到的位置（秒）。
   *
   * 本机进度条靠它推进——远端接管后本机 `<audio>` 是静音的，
   * `timeupdate` 不会触发，`currentTime` 自己不会走。
   */
  positionSeconds: number;
  /** 曲目总时长（秒）。0 = 还不知道。 */
  durationSeconds: number;
  /** 是否暂停。注意 phase 在暂停时仍是 'streaming'。 */
  paused: boolean;
  /** 这首放完了（所有 AU 送完且都播到了）。 */
  finished: boolean;
  /**
   * 设备当前音量（0..100）。`undefined` = 还没读到。
   *
   * 由握手后的 `GET_VOLUME(0x000e)` 拿一次，之后 `setVolume` 时同步更新。
   * 设备自己用遥控器改音量不会主动通知我们，需要的话得重新读。
   */
  volume?: number;
  /**
   * 设备元数据（`GET_DEVICE_INFO` 读到的）。
   *
   * `undefined` = 还没读到（或设备不支持这个查询）。
   * 主要用来在 UI 上显示设备真名，而不是 IP。
   */
  deviceInfo?: MiPlayDeviceInfo;
}

export class MiPlaySession {
  private ctrl: ControlSession | null = null;
  private targetHost: string;
  private localIp = '';
  private listener: net.Server | null = null;
  private rtspSocket: net.Socket | null = null;
  private audioSocket: net.Socket | null = null;
  private auxSocket: net.Socket | null = null;
  /** 手机/平板 MultiPort 的 image 通道（封面/图像）。 */
  private imageSocket: net.Socket | null = null;
  /** 手机/平板 MultiPort 的 audio 通道。 */
  private multiAudioSocket: net.Socket | null = null;
  /** 本次会话是否走了 MultiPort（决定 TIME_OFFSET 发几次、音频写哪条连接）。 */
  private multiPortUsed = false;
  private timerServer: TimerServer | null = null;
  private rtsp: RtspSource | null = null;
  private packetizer: PacketizerState | null = null;
  private source = createAuQueue();

  private cfg: Required<Omit<
    MiPlaySessionConfig,
    'nowUs' | 'audioSrc' | 'audioHeaders' | 'volume' | 'onVolumeChanged'
  >> & {
    nowUs: () => number;
    audioSrc?: string;
    audioHeaders?: Record<string, string>;
    volume?: number;
    onVolumeChanged?: (volume: number) => void;
  };

  private phase: MiPlaySessionPhase = 'connecting';
  private timeOffsetUs = 0;
  private playbackDelayUs: number;
  private ausWritten = 0;
  /** 最后一次成功送出 AU 的墙钟时刻（µs）。用于 AU 送完后继续推算播放位置。 */
  private lastSendUs = 0;
  private lastPtsUs = 0;
  private error = '';
  private mediaTitle = '';
  private mediaArtist = '';
  /** 曲目总时长（毫秒）。0 表示还不知道。 */
  private mediaDurationMs = 0;
  /** 最近一次上报给电视的播放位置（毫秒）。暂停时用它保持不动。 */
  private lastReportedPositionMs = 0;
  /**
   * 这次 seek 是「热」的吗（链路已在 streaming）。
   *
   * 热 seek 跳过 runway 预热：电视那边缓冲还是满的，
   * 重新灌 14 帧只会让跳转多等 300 ms。
   */
  private hotSeek = false;
  /**
   * 这首放完了吗。
   *
   * 推流模式下电视不会主动告诉我们「播完」——它只会静下来等新数据。
   * 判定条件：所有 AU 都送出去了、队列空了、而且已经过了
   * 「最后一个 AU 播到电视」的时刻。
   *
   * 没有这个标志，`phase` 会永远停在 'streaming'，
   * 渲染侧的 `output.stopped` 永远是 false，自动切下一首就永远不会触发。
   */
  private finished = false;
  /** 渲染侧是否已经编码结束（没有更多 AU）。 */
  private sourceEnded = false;
  /** 下一次取到 AU 时要不要重置节奏基准（seekToStart 置位）。 */
  private pendingReanchor = false;
  /** 最近一次上报的完整元数据，PLAY 之后补推用。 */
  private pendingMediaOpts: {
    album?: string;
    durationMs?: number;
    coverBase64?: string;
    lyricsBase64?: string;
  } = {};
  private rtspCseq = 6; // 运行期 TIME_OFFSET 从 6 起

  private paused = false;
  private stopped = false;

  // 时钟推进（暂停恢复时需要重新锚定）
  private streamStartedAtUs = 0;
  private streamSentCount = 0; // 已发出的 AU 数（仅用于时钟）
  /**
   * 曲目内的起始偏移（µs）。
   *
   * 中途投送或 seek 时非 0：媒体 PTS 要带上它，进度条也从这里起算。
   * 从 0 开始投送时是 0。
   */
  private basePositionUs = 0;

  // 心跳线程句柄
  private heartbeatTimer: NodeJS.Timeout | null = null;
  /** RTSP 运行期应答定时器。电视不发请求也要一直挂着，否则会话会被判定失效。 */
  private rtspKeepaliveTimer: NodeJS.Timeout | null = null;
  /** 进度上报定时器。电视的进度条靠 SET_POSITION 驱动。 */
  private positionTimer: NodeJS.Timeout | null = null;

  constructor(host: string, cfg: MiPlaySessionConfig = {}) {
    this.targetHost = host;
    this.cfg = {
      identity: cfg.identity ?? DEFAULT_IDENTITY,
      playbackDelayUs: cfg.playbackDelayUs ?? DEFAULT_DELAY_US,
      reverseAcceptTimeoutMs: cfg.reverseAcceptTimeoutMs ?? REVERSE_ACCEPT_TIMEOUT_MS,
      gracefulCloseMs: cfg.gracefulCloseMs ?? 500,
      nowUs: cfg.nowUs ?? (() => Math.floor(performance.now() * 1000)),
      audioSrc: cfg.audioSrc,
      audioHeaders: cfg.audioHeaders,
      volume: cfg.volume,
    };
    this.playbackDelayUs = clampDelay(this.cfg.playbackDelayUs);
  }

  /** 启动投送：connect → 反向监听 → OPEN → 反向接入 → RTSP → TIME_OFFSET → 推流。 */
  async start(): Promise<void> {
    try {
      this.phase = 'connecting';

      // 1. 8899 连接 + Legacy 引导
      this.ctrl = await ControlSession.connect(this.targetHost);
      /*
       * 挂设备侧音量变化回调。
       *
       * 设备用遥控器/旋钮改音量时会推 `0x0022 NOTIFY`（`06 'volume' 07 u32be`），
       * `ControlSession` 的常驻读取泵解出来后就调这里。
       *
       * 转发给 manager → IPC → 渲染进程，客户端数字立刻跟着动，
       * 不用等 1.5 秒轮询。
       */
      this.ctrl.onVolumeChanged = (v) => {
        this.cfg.onVolumeChanged?.(v);
      };
      // 用系统网卡枚举拿本机 IP——socket.localAddress 在新版 Node 里
      // 可能 undefined（TCP 刚 connect 完还没完全 bind）或 IPv6 映射
      this.localIp = pickLocalIpFor(this.targetHost);

      this.phase = 'bootstrapping';
      await this.ctrl.bootstrapLegacy(this.cfg.identity);

      // 2. 本地 listener（等反向 TCP）
      this.listener = net.createServer();
      this.listener.listen(0, this.localIp);
      await new Promise<void>((resolve) => {
        this.listener?.once('listening', resolve);
      });
      const port = (this.listener.address() as net.AddressInfo).port;

      // 3. UDP TimerServer（时钟同步）
      this.timerServer = new TimerServer(this.localIp);
      await this.timerServer.bind();
      this.timerServer.start([this.targetHost]);

      /*
       * 3.4 SET_PLAY_SOURCE —— 握手后的第一帧业务消息。
       *
       * 与 Python `web_cast.py` 的握手后流程严格对齐，那里只有 4 帧：
       *     handshake() → set_play_source() → set_mirror_key() → open_stream()
       *
       * 全部用连续 seq，**不读任何 ACK**。真机上 SET_PLAY_SOURCE 的
       * ACK(0x0041) 从来不回（日志已证实），等它就是白等 5 秒。
       */
      this.ctrl.preparePlayback(this.cfg.identity);

      // 3.5 SET_MIRROR_KEY —— 媒体加密密钥，必须在 Open 之前交给电视
      //
      // 三个 key 都由本端随机生成。不发这一帧，电视没有解密凭据，
      // 反向连接即使建起来也不会真正出声。
      const streamKey = randomHex16();
      const streamIv = randomHex16();
      const mediaAuthKey = randomHex16();
      this.ctrl.setMirrorKey(mediaAuthKey, streamKey, streamIv, this.localIp);
      console.log(`[miplay] mirror keys: streamKey=${streamKey} streamIV=${streamIv}`);

      // 4. 发 OPEN
      this.ctrl.sendOpen(this.localIp, port);

      /*
       * 4.5 异步读设备音量 + 设备信息。
       *
       * 放在 OPEN 之后：`bootstrapLegacy` / `preparePlayback` / `sendOpen`
       * 这三段都不读帧，此时链路空闲，不会和别处抢 `frameQueue`。
       *
       * **不 await**：等超时会把握手拖慢，而音量/设备名只是展示信息，
       * 拿不到不影响投送。
       *
       * 两条查询是**串行**的（用 `await` 串起来），不并发：
       * `waitFor` 现在会把不匹配的帧放回队列（见 control.ts 里的注释），
       * 并发也不会丢帧，但串行能保证日志顺序可读，且少一轮队列往返。
       *
       * 参考实现里 cozyting 是在 safety bootstrap 之后发
       * `GET_DEVICE_INFO`（`control.rs:431`），我们走的是 Python 的
       * legacy 路径、没有那套 bootstrap 序列，所以单独读一次。
       */
      void (async () => {
        const v = await this.ctrl?.getVolume();
        if (v !== undefined) console.log(`[miplay] 设备音量: ${v}`);
        await this.ctrl?.getDeviceInfo();
      })();

      // 5. 等反向 TCP：先等第一条（必须成功，这是 RTSP 控制通道），
      //    剩下的 Aux/Audio 会在 RTSP 交互过程中陆续到（实测 M3 GET_PARAMETER 之后才齐），
      //    起后台 accept 继续收，同时开始握手。
      this.phase = 'waiting_reverse';
      const socks: net.Socket[] = [];

      // 第一条必须等住（RTSP 通道），10 秒超时
      const first = await new Promise<net.Socket>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout waiting for first reverse connection')), this.cfg.reverseAcceptTimeoutMs);
        this.listener?.once('connection', (s) => { clearTimeout(t); resolve(s); });
      });
      first.setNoDelay(true);
      socks.push(first);

      // 起后台 accept（最多再等 5 秒，到点就停，没到的丢了也没关系）
      const acceptRemaining = async (): Promise<void> => {
        const bgDeadline = Date.now() + 5000;
        while (Date.now() < bgDeadline) {
          try {
            const s = await new Promise<net.Socket>((resolve, reject) => {
              const t = setTimeout(() => reject(new Error('bg accept timeout')), Math.max(500, bgDeadline - Date.now()));
              this.listener?.once('connection', (ss) => { clearTimeout(t); resolve(ss); });
            });
            s.setNoDelay(true);
            socks.push(s);
          } catch {
            return;
          }
        }
      };
      void acceptRemaining(); // 不 await，和 RTSP 并行

      // 至少一条就行（RTSP），audio/aux 后面会陆续来
      // 分配 socks[0] = RTSP；audio/aux 按到达顺序追加
      this.rtspSocket = socks[0];

      // 6. RTSP 握手（会在所有 socks 里扫 SETUP/PLAY，等齐再往下走）
      this.phase = 'rtsp_handshake';
      this.packetizer = createPacketizerState();
      const timerPort = this.timerServer.port;
      const sessionId = String(Math.floor(Math.random() * 900_000_000) + 100_000_000);
      this.rtsp = new RtspSource({ localIp: this.localIp, timerPort, sessionId });

      // 把 socks 数组传给 RTSP 握手，让它在所有 socket 里扫消息
      await this.runRtspHandshake(socks);

      // 握手完成后，至少 2 条应该到齐了（RTSP + 至少一条数据通道）
      // audio socket 取最后到的那条
      if (socks.length >= 2) {
        this.auxSocket = socks[1];
        this.audioSocket = socks[socks.length - 1]; // 最后到的当 audio
      } else {
        this.audioSocket = socks[0]; // 只有一条就用同一条
      }
      this.audioSocket.setNoDelay(true);

      // 7. TIME_OFFSET（起播时钟）
      //
      // 必须真的发出去。这个值告诉电视「媒体 PTS=0 对应哪个墙钟时刻」，
      // 电视据此算当前该播到哪、以及延迟是否为正。只赋值不发，
      // 电视会把 latency 钳到 0，渲染器不启动——进度条走但没声音。
      this.phase = 'streaming';
      this.streamStartedAtUs = this.cfg.nowUs();
      this.timeOffsetUs = this.streamStartedAtUs + this.playbackDelayUs;
      /*
       * 有 MultiPort 的设备（手机/平板）在 SETUP 阶段已经发过 TIME_OFFSET
       * （CSeq 5，回 200 之前）。这里再发一次会让它收到两个不同 CSeq 的
       * 时间基准，可能把播放时钟重置到错误的位置。
       */
      if (!this.multiPortUsed) {
        this.sendTimeOffset(this.timeOffsetUs);
      }

      // 7.5 电视已经开始渲染，把元数据推过去
      //
      // 参考实现在收到 PLAY 的回调里立刻 set_media_info：此时电视的播放卡片已经
      // 建立，正等着歌名/封面/歌词。太早推电视可能还没准备好接收。
      // renderer 若已经上报过（setMediaInfo 存下来的），这里补推一次。
      if (this.mediaTitle) {
        this.ctrl.sendMediaInfo(
          this.mediaTitle,
          this.mediaArtist,
          this.cfg.identity.sourceName,
          this.ctrl.status.volume ?? 80,
          this.pendingMediaOpts,
        );
        console.log(`[miplay] metadata pushed after PLAY: ${this.mediaArtist} - ${this.mediaTitle}`);
      }

      // 7.6 设音量
      //
      // 参考实现在 accept_rest() 之后立刻 set_volume，和媒体流几乎同时。
      //
      // **只有调用方明确给了音量才发这一帧。**
      // 原来这里是 `this.cfg.volume ?? VOLUME_CAP`，没传就默认 100——
      // 等于每次投送都把设备音量强行拉到满，用户原本调到 30 也会被覆盖，
      // 而且 `setVolume` 会写回 `deviceStatus.volume`，
      // 把刚读到的真实值冲掉（表现就是「刚连上有值，几秒后变了/没了」）。
      //
      // 没指定就保留设备当前音量，这也是用户更期待的默认行为。
      if (this.cfg.volume !== undefined) {
        try {
          const target = Math.max(0, Math.min(VOLUME_CAP, this.cfg.volume));
          this.ctrl.setVolume(target);
          console.log(`[miplay] 音量设为 ${target}`);
        } catch (e) {
          console.warn('[miplay] 设置音量失败:', e);
        }
      } else {
        console.log('[miplay] 未指定音量，保留设备当前值');
      }

      // 8. 起 RTSP 运行期应答
      //
      // 必须在推流之前挂上：电视会在起播后几秒内发 OPTIONS / GET_PARAMETER，
      // 没人应答它就判定会话失效并断开（表现是播几秒就退出）。
      this.startRtspKeepalive();

      // 8.5 起进度上报
      //
      // 电视的进度条只认 SET_POSITION(0x0056)。不发这个命令，
      // 播放卡片上就只有歌名歌手而没有进度——和实际现象一致。
      this.startPositionReporting();

      // 9. 起心跳线程
      this.heartbeatTimer = setInterval(() => {
        if (this.stopped || !this.ctrl) return;
        try {
          this.ctrl.heartbeat();
        } catch { /* 忽略 */ }
      }, HEARTBEAT_INTERVAL_MS);

      // 9. 音频由渲染进程的 WebCodecs 管线推送
      //
      // 解码和编码都在渲染进程做（Electron 自带的 AudioEncoder），
      // 通过 pushFrame IPC 把 AU 推进来，不需要任何外部二进制。
      //
      // audioSrc 仍然保留：渲染进程需要它去 fetch 音频，
      // 但解码/编码都在渲染进程做，主进程只负责打包成 TS/RTP。
      console.log('[miplay] 等待渲染进程 WebCodecs 推 AU');

      // 10. 起推流线程（不阻塞 start()）
      void this.streamLoop();
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.phase = 'error';
      this.cleanup();
      throw err;
    }
  }

  /* ---------- RTSP 握手 ---------- */

  private async runRtspHandshake(socks: net.Socket[]): Promise<void> {
    if (!this.rtsp || !this.rtspSocket) throw new Error('rtsp not ready');

    // 每条 sock 独立 buffer，监听所有 data
    const sockBufs: Buffer[] = socks.map(() => Buffer.alloc(0));
    socks.forEach((s, i) => {
      s.on('data', (chunk: Buffer) => { sockBufs[i] = Buffer.concat([sockBufs[i], chunk]); });
    });

    // 所有 sock buffer 里扫完整 RTSP 消息
    const readRtspMsg = async (timeoutMs = 30000): Promise<{ raw: Buffer; sockIdx: number }> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        for (let i = 0; i < sockBufs.length; i++) {
          const buf = sockBufs[i];
          const headerEnd = buf.indexOf('\r\n\r\n');
          if (headerEnd === -1) continue;
          const htxt = buf.subarray(0, headerEnd).toString('ascii');
          const cl = htxt.match(/Content-Length:\s*(\d+)/i);
          const bodyN = cl ? parseInt(cl[1], 10) : 0;
          const total = headerEnd + 4 + bodyN;
          if (buf.length >= total) {
            const raw = buf.subarray(0, total);
            sockBufs[i] = buf.subarray(total);
            return { raw, sockIdx: i };
          }
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error('rtsp handshake timeout');
    };

    const send = (buf: Buffer): void => { this.rtspSocket?.write(buf); };

    // M1: 我们发 OPTIONS
    send(this.rtsp.m1Options());

    // M2: 等音箱 OPTIONS 或 200 OK 对 CSeq=1 的应答
    let gotOk = false;
    let gotReq = false;
    while (!(gotOk && gotReq)) {
      const { raw } = await readRtspMsg();
      const msg = parseRtspMessage(raw).message;
      if (msg.startLine.startsWith('RTSP/1.0 200') && msg.headers['cseq'] === '1') {
        gotOk = true;
      } else if (msg.startLine.startsWith('OPTIONS')) {
        gotReq = true;
        send(this.rtsp.optionsResponse(parseInt(msg.headers['cseq'] ?? '1', 10), false));
      }
    }

    // M3: GET_PARAMETER 能力协商
    send(this.rtsp.m3GetCapabilities());
    const capsResp = parseRtspMessage((await readRtspMsg(10000)).raw).message;
    const capsText = capsResp.body.toString('latin1');
    /*
     * 能力应答只做**记录**，不因为它没写 AAC 就中断。
     *
     * 参考实现的态度：
     *   - Python（`miplay_media_server.py:234`）只警告，接受
     *     `AAC 00000001` 或 `15 3`，继续 M4
     *   - sound-share 作为接收端**完全不校验**，只看 v1/v2 字段在不在
     *   - cozyting 硬校验，但它只对音箱，没考虑手机/平板
     *
     * 而 M4 里我们本来就**主动告诉**对端要用 AAC，不依赖它先声明。
     */
    const hasV1 = /wfd_audio_codecs\s*:/.test(capsText);
    const hasV2 = capsText.includes('wfd_audio_codecs_v2');
    const advertisesAac =
      capsText.includes('AAC 00000001') || capsText.includes('15 3');
    console.log(
      `[miplay] 能力应答: v1=${hasV1} v2=${hasV2} ` +
        `${capsText.replace(/\r\n/g, ' | ').slice(0, 300)}`,
    );
    if (!advertisesAac) {
      console.warn('[miplay] 对端未声明 AAC 00000001（继续，M4 会主动指定）');
    }
    if (hasV2 && !hasV1) {
      console.log('[miplay] 对端是 audio-display 类设备（只认 v2 能力）');
    }

    // M4: SET_PARAMETER codec + TCP interleaved（按 M3 声明的能力选 body）
    send(this.rtsp.m4SetParams({ hasV1, hasV2 }));
    let resp = parseRtspMessage((await readRtspMsg(5000)).raw).message;
    if (!resp.startLine.includes(' 200 ')) throw new Error(`M4 failed: ${resp.startLine}`);

    // M5: SET_PARAMETER trigger SETUP
    send(this.rtsp.m5TriggerSetup());
    resp = parseRtspMessage((await readRtspMsg(5000)).raw).message;
    if (!resp.startLine.includes(' 200 ')) throw new Error(`M5 failed: ${resp.startLine}`);

    // 等音箱 SETUP（扫所有 socks）
    const setupMsg = parseRtspMessage((await readRtspMsg(15000)).raw).message;
    if (!setupMsg.startLine.startsWith('SETUP')) throw new Error(`expected SETUP, got ${setupMsg.startLine}`);

    /*
     * 处理 MultiPort：手机/平板（audio-display 类）用**独立的音频连接**。
     *
     * 音箱/电视的 SETUP 只有 `Transport: RTP/AVP/TCP;interleaved=0-1`，
     * 音频直接走 RTSP 那条 TCP 的 interleaved 通道。
     *
     * 平板（版本串形如 `2.1.5071614`）会多带一个头：
     *     MultiPort: image_port=<p1>;multi_port=<p2>
     * 这两个是**设备侧本地端口**，即设备反向连到我们时用的源端口。
     * 我们已经在 accept 那批反向连接里，只是不知道哪条是音频。
     * 按 remotePort 认领即可——不要主动外连。
     *
     * sound-share 的接收端写法（`wfd_rtsp_server.cpp:454`）：
     *     claimed_data_sock = claim_pending_port_socket(media_port);
     *
     * 没带这个头时保持原行为（单连接 interleaved），不影响音箱。
     */
    const multiPort = setupMsg.headers['multiport'] ?? '';
    if (multiPort) {
      const imagePort = parseMultiPortField(multiPort, 'image_port');
      const audioPort = parseMultiPortField(multiPort, 'multi_port');
      console.log(
        `[miplay] SETUP 带 MultiPort: image=${imagePort ?? '-'} multi=${audioPort ?? '-'}`,
      );
      if (audioPort) {
        // 设备那两条数据连接可能还没 accept 完，先等音频端口出现
        await this.waitForPeerPort(audioPort, socks, 3000);
        this.claimMultiPortSockets(imagePort, audioPort, socks);
      }
    }

    /*
     * 回 SETUP 200。
     *
     * 顺序有讲究：`sound-share` 在**回 200 之前**先发 TIME_OFFSET
     * （`wfd_rtsp_server.cpp:437-447`，注释说官方接收端在 SETUP 响应前
     * 期望 TIME_OFFSET）。我们原来回完 200 才发，音箱能接受，
     * 但平板可能不会。这里按参考实现提前。
     */
    if (multiPort) {
      this.sendTimeOffset(this.cfg.nowUs() + this.cfg.playbackDelayUs, 5);
    }
    send(this.rtsp.setupResponse(setupMsg.headers['transport'] ?? ''));

    // 等 PLAY
    //
    // 中间会夹着对端对我们 TIME_OFFSET 的 200 OK（CSeq 5）。
    // 直接断言 PLAY 会撞上它——「expected PLAY, got RTSP/1.0 200 OK」。
    // 参考实现也是循环跳过（`cozyting/rtsp.rs:220-228`：发完 TIME_OFFSET
    // 等 CSeq=5 的 200，期间允许夹带 VIDEO_LATENCY 等请求）。
    const playMsg = await this.waitForPlay(readRtspMsg, send);
    if (!playMsg) throw new Error('expected PLAY, timeout');
    send(this.rtsp.playResponse());
    // TIME_OFFSET 由 caller 设置后再发
  }

  /**
   * 等到 PLAY 请求，跳过途中无关的 RTSP 消息。
   *
   * SETUP 之后设备会先回我们 TIME_OFFSET 的 200 OK，然后才发 PLAY。
   * 也可能夹带 GET_PARAMETER / OPTIONS 等保活请求，都要应答掉，
   * 否则对端会一直等。
   */
  private async waitForPlay(
    readRtspMsg: (timeoutMs?: number) => Promise<{ raw: Buffer; sockIdx: number }>,
    send: (buf: Buffer) => void,
  ): Promise<ReturnType<typeof parseRtspMessage>['message'] | null> {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      let raw: Buffer;
      try {
        ({ raw } = await readRtspMsg(Math.max(200, deadline - Date.now())));
      } catch {
        // readRtspMsg 超时会抛，这里当作「等不到」处理
        return null;
      }
      const msg = parseRtspMessage(raw).message;
      if (msg.startLine.startsWith('PLAY')) return msg;

      // 对端对我们请求的应答（TIME_OFFSET 的 200）：忽略
      if (msg.startLine.startsWith('RTSP/1.0 200')) {
        console.log(
          `[miplay] 跳过应答: ${msg.startLine} CSeq=${msg.headers['cseq'] ?? '-'}`,
        );
        continue;
      }
      // 对端的保活请求：回 200
      if (msg.startLine.startsWith('OPTIONS')) {
        send(this.rtsp!.optionsResponse(Number.parseInt(msg.headers['cseq'] ?? '1', 10), true));
        continue;
      }
      if (msg.startLine.startsWith('GET_PARAMETER')) {
        send(this.rtsp!.genericOk(Number.parseInt(msg.headers['cseq'] ?? '1', 10)));
        continue;
      }
      if (msg.startLine.startsWith('VIDEO_LATENCY')) {
        send(this.rtsp!.genericOk(Number.parseInt(msg.headers['cseq'] ?? '1', 10)));
        continue;
      }
      console.log(`[miplay] 等 PLAY 期间收到未知消息: ${msg.startLine}`);
    }
    return null;
  }

  /**
   * 认领 MultiPort 声明的数据通道。
   *
   * **方向是「设备连我们」，不是「我们连设备」。**
   *
   * 平板（audio-display 类）在 SETUP 里告诉我们：
   *     MultiPort: image_port=P1;multi_port=P2
   * 这里的 P1/P2 是**设备侧的本地端口**，即设备反向连到我们时用的
   * 源端口。我们要在已接受的连接里按 `remotePort` 匹配出来，
   * 而不是主动去连 P1/P2。
   *
   * sound-share 的接收端就是这么做的（`wfd_rtsp_server.cpp:454`）：
   *     claimed_data_sock = claim_pending_port_socket(media_port);
   * 它从「已 accept 但还没认领」的 socket 里按对端端口挑。
   *
   * 之前这里写成 `net.createConnection({ host, port })` 主动外连，
   * 方向反了：设备并没有在 P1/P2 上监听，连过去必然失败（超时），
   * 而真正承载音频的那条反向连接一直没被认领。
   *
   * 匹配不上时不抛异常：音箱路径根本不会走到这里（SETUP 没有
   * MultiPort 头），平板上也还有单连接 interleaved 可以退。
   */
  private claimMultiPortSockets(
    imagePort: number | null,
    audioPort: number,
    socks: net.Socket[],
  ): void {
    const claimed = new Set<net.Socket>();
    if (this.rtspSocket) claimed.add(this.rtspSocket);

    const take = (port: number, label: string): net.Socket | null => {
      for (const s of socks) {
        if (claimed.has(s)) continue;
        if (s.remotePort === port) {
          claimed.add(s);
          console.log(
            `[miplay] ${label} 通道已认领（对端 ${s.remoteAddress}:${port}）`,
          );
          return s;
        }
      }
      console.warn(`[miplay] ${label} 通道未找到对端端口 ${port}`);
      return null;
    };

    if (imagePort) {
      this.imageSocket = take(imagePort, 'image');
    }
    this.multiAudioSocket = take(audioPort, 'multi-audio');
    this.multiPortUsed = this.multiAudioSocket !== null;
  }

  /**
   * 等某条反向连接的源端口出现（最多 `timeoutMs`）。
   *
   * SETUP 到达时，设备那两条数据连接不一定已经 accept 完——
   * 后台 accept 只跑 5 秒，晚到的会被丢掉。这里在认领前补一次等待，
   * 端口一到就返回。
   */
  private async waitForPeerPort(
    port: number,
    socks: net.Socket[],
    timeoutMs = 3000,
  ): Promise<net.Socket | null> {
    const found = socks.find((s) => s.remotePort === port);
    if (found) return found;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.listener?.off('connection', onConn);
        resolve(null);
      }, timeoutMs);

      const onConn = (s: net.Socket): void => {
        s.setNoDelay(true);
        /*
         * 去重：`acceptRemaining` 也在监听同一个 `connection` 事件，
         * 同一条 socket 会被两边都收到。不加判断会 push 两次，
         * 后续按 remotePort 匹配时可能拿到同一条。
         */
        if (!socks.includes(s)) socks.push(s);
        if (s.remotePort === port) {
          clearTimeout(timer);
          this.listener?.off('connection', onConn);
          resolve(s);
        }
      };
      this.listener?.on('connection', onConn);
    });
  }

  /**
   * 发 TIME_OFFSET（起播后立即发，恢复播放/切歌时也要发）。
   *
   * `explicitCseq` 用于 SETUP 阶段那次：参考实现固定用 CSeq 5
   * （`sound-share/wfd_rtsp_server.cpp:439` 的 `build_time_offset_req(.., 5)`，
   * cozyting 的 `rtsp.rs:168-173` 也是 5）。此时 `rtspCseq` 还没到运行期，
   * 用自增会得到 7，和平板预期的序号对不上。
   */
  sendTimeOffset(offsetUs: number, explicitCseq?: number): void {
    if (!this.rtsp || !this.rtspSocket) return;
    const cseq = explicitCseq ?? ++this.rtspCseq;
    try {
      this.rtspSocket.write(this.rtsp.timeOffset(cseq, offsetUs));
    } catch { /* socket 可能已关 */ }
  }

  /* ---------- 推流 ---------- */

  /**
   * 周期性上报播放进度（SET_POSITION 0x0056）。
   *
   * 电视的进度条完全靠这个命令驱动——元数据里没有进度字段。
   *
   * ## 为什么要扣掉起播延迟
   *
   * 进度条应该显示「**电视正在播的那一帧**」，不是「我们已经送出去的那一帧」。
   * 两者差着整整一段缓冲：
   *
   *   - 起播时先一口气灌 runway 个 AU（14 帧 ≈ 300 ms）做预热
   *   - 之后每帧还按 `playbackDelayUs`（800 ms）提前送出
   *
   * 所以送出去的永远跑在播放点前面。直接拿 `streamSentCount` 上报，
   * 进度条会比声音快大约 1 秒，而且一直超前。
   *
   * 正确算法：已送出的时长 − 缓冲深度 = 电视实际播到的位置。
   *
   * 时间基准用 AU 数而不是墙钟：暂停时 AU 不推进，进度也该停住。
   */
  private startPositionReporting(): void {
    if (this.positionTimer) clearInterval(this.positionTimer);

    this.positionTimer = setInterval(() => {
      if (this.stopped || !this.ctrl || this.paused) return;
      try {
        /*
         * 用 `currentPositionMs()`，不要在这里重算一遍。
         *
         * 之前这里手写了「已送出 − 缓冲」的公式，和 `currentPositionMs()`
         * 是两份实现。后来给 `currentPositionMs()` 加了
         * 「AU 送完后按墙钟推进」和「streamSentCount 为 0 时返回起点」，
         * 这里没同步——结果本机进度条（走 status.positionSeconds）
         * 和电视收到的 SET_POSITION 是两套数字，越到结尾差得越多。
         *
         * 一份实现，两处共用。
         */
        const posMs = this.currentPositionMs();
        this.lastReportedPositionMs = posMs;
        this.ctrl.setPosition(posMs);
      } catch { /* 链路可能已断 */ }
    }, POSITION_INTERVAL_MS);

    console.log(
      `[miplay] 进度上报已启动（每 ${POSITION_INTERVAL_MS} ms，` +
      `扣除缓冲 ${Math.round(this.playbackDelayUs / 1000)} ms）`,
    );
  }

  /**
   * 应答运行期 RTSP 请求，防止电视主动断开会话。
   *
   * 这是**关键缺失**：Python 参考实现在 `accept_rest()` 之后立刻起一个线程
   * 持续读 RTSP 通道并回 200。没有这个循环，电视发来的
   * OPTIONS / GET_PARAMETER / TEARDOWN 都没人应答，
   * 几秒到十几秒后它就判定会话失效，直接断开——表现为「播了一会儿就退出」。
   *
   * `VIDEO_LATENCY` 是电视上报的渲染延迟，**不是请求**，直接忽略。
   */
  private startRtspKeepalive(): void {
    const sock = this.rtspSocket;
    if (!sock || !this.rtsp) return;

    let buf = Buffer.alloc(0);

    const onData = (chunk: Buffer): void => { buf = Buffer.concat([buf, chunk]); };
    sock.on('data', onData);

    const timer = setInterval(() => {
      if (this.stopped || !this.rtsp) { clearInterval(timer); return; }

      // 把缓冲区里所有**完整**的 RTSP 消息处理掉
      for (;;) {
        let parsed: { message: ReturnType<typeof parseRtspMessage>['message']; consumed: number };
        try {
          parsed = parseRtspMessage(buf);
        } catch {
          break; // 头还没收全，等下一次
        }
        if (parsed.consumed <= 0) break;
        buf = buf.subarray(parsed.consumed);

        const msg = parsed.message;
        const startLine = msg.startLine ?? '';

        if (startLine.startsWith('RTSP/')) continue; // 应答不是请求

        const method = startLine.split(' ')[0];
        const cseq = parseInt(msg.headers['cseq'] ?? '0', 10) || 0;

        if (method === 'VIDEO_LATENCY') continue; // 上报，不是请求

        console.log(`[miplay] rtsp 运行期请求: ${method} (CSeq ${cseq})`);

        try {
          if (method === 'TEARDOWN') {
            sock.write(this.rtsp.genericOk(cseq));
            console.log('[miplay] 电视发来 TEARDOWN，结束投送');
            clearInterval(timer);
            sock.off('data', onData);
            this.stop();
            return;
          }
          if (method === 'OPTIONS') {
            sock.write(this.rtsp.optionsResponse(cseq, true));
          } else {
            sock.write(this.rtsp.genericOk(cseq));
          }
        } catch {
          clearInterval(timer);
          sock.off('data', onData);
          return;
        }
      }
    }, 100);

    this.rtspKeepaliveTimer = timer;
    console.log('[miplay] RTSP 运行期应答已启动');
  }

  pushAu(au: AacAu): void {
    if (this.stopped) return;
    this.source.pushAu(au);
  }

  /**
   * 当前待发 AU 数。渲染进程靠它做背压。
   *
   * 渲染进程编码一首歌只要两三秒，主进程按 46 AU/秒往外送。
   * 没有这个反馈，渲染进程几秒内就能把队列灌爆。
   */
  get queueDepth(): number {
    return this.source.length();
  }

  /**
   * 推流主循环：按 AU 墙钟节奏写 audio socket。
   *
   * 两个时间轴要分清：
   *   - **媒体时间轴**（PTS）：从 0 开始，每个 AU 加 21333 µs。这是流内部的时间。
   *   - **墙钟时间轴**：由 TIME_OFFSET 告诉电视「PTS=0 落在哪个墙钟时刻」。
   *
   * 之前把 PTS 直接写成墙钟（streamStartedAtUs + n*AU_US），电视收到一个
   * 十几亿微秒的 PTS，和 TIME_OFFSET 对不上，于是算出负延迟 → 不渲染。
   *
   * 起播时先一口气推 runway 个 AU 做预热（不进 pacing），之后才按节奏推。
   */
  private async streamLoop(): Promise<void> {
    try {
      /*
       * runway 和 tStart 都会随 seek 变化，不能在循环外定死。
       *
       * 冷启动要灌满 runway 做预热（防止电视一开始没数据可播）；
       * 热 seek（链路已在 streaming）电视缓冲还是满的，不需要重新灌，
       * 直接按节奏推就行——否则每拖一次进度条都白等 300 ms。
       */
      let runway = startupRunwayAus(this.playbackDelayUs);
      console.log(`[miplay] startup runway ${runway} AUs (${(runway * AU_US / 1000).toFixed(0)} ms)`);
      let tStart = Date.now();

      /** seek 后重置节奏基准。热 seek 把 runway 降到 2。 */
      const reanchor = (): void => {
        runway = this.hotSeek ? 2 : startupRunwayAus(this.playbackDelayUs);
        tStart = Date.now();
        if (this.hotSeek) {
          console.log(`[miplay] 热 seek：runway 降到 ${runway} AUs`);
        }
      };

      while (!this.stopped) {
        // 等一个 AU（最长等 1 秒——渲染器如果没在推就空转）
        const au = await this.source.nextAu(1000);

        if (!au) {
          /*
           * 队列空。
           *
           * 三种情况要分开：
           *   1. 渲染侧已经编码完了（`sourceEnded`）→ 等最后一个 AU 播到，
           *      然后置 finished，让渲染侧切下一首；
           *   2. 还在编码（刚开始解码/编码慢）→ 继续等；
           *   3. 用户切歌中 → 继续等。
           *
           * 之前这里无条件 continue，`phase` 永远停在 'streaming'，
           * 渲染侧 `output.stopped` 永远 false，自动切下一首永远不触发。
           */
          this.checkFinished();
          continue;
        }

        // 又有数据了：说明是切歌/seek，清掉播完标记
        if (this.finished) {
          this.finished = false;
          this.sourceEnded = false;
        }

        // 暂停中：丢掉 AU，但不退出（恢复后从当前时间继续）
        if (this.paused) {
          this.source.flush();
          continue;
        }

        /*
         * 媒体时间轴：从 basePositionUs 起算，与 TIME_OFFSET 配合使用。
         *
         * 从头投送时基准是 0；中途投送或 seek 后基准是曲目内的起始位置。
         * 不加这个基准，电视会把第 60 秒的歌当成第 0 秒播，进度条从头跑。
         */
        // seek 后第一次取到 AU：重置节奏基准
        if (this.pendingReanchor) {
          this.pendingReanchor = false;
          reanchor();
        }

        const index = this.streamSentCount;
        const ptsUs = this.basePositionUs + index * AU_US;
        this.lastPtsUs = ptsUs;

        // 节奏控制：不要跑到播放点前面去。前 runway 个 AU 不等待，直接灌满缓冲。
        const targetMs = tStart + (index + runway) * AU_US / 1000;
        const waitMs = targetMs - Date.now();
        if (waitMs > 0) await new Promise((r) => setTimeout(r, Math.min(waitMs, 200)));

        const includePcr = true;
        const interleaveFrames = packetizeAu(au.aac, ptsUs, includePcr, this.packetizer!);

        /*
         * 写音频通道。
         *
         * 两种设备走不同的连接：
         *   - 音箱/电视：SETUP 不带 MultiPort，音频走 RTSP 那条 TCP 的
         *     interleaved 通道（`audioSocket`）
         *   - 手机/平板：SETUP 带 `MultiPort: ..;multi_port=P`，音频走
         *     我们主动连到 P 的独立连接（`multiAudioSocket`）
         *
         * 之前只写 `audioSocket`，平板上那条 MultiPort 连接建了却从不写，
         * 于是「握手全过、连接全通、就是没声音」。
         */
        const out = this.multiAudioSocket ?? this.audioSocket;
        for (const frame of interleaveFrames) {
          try {
            out?.write(frame);
          } catch (err) {
            throw new Error(`audio write: ${err}`);
          }
        }

        this.streamSentCount++;
        this.ausWritten++;
        this.lastSendUs = this.cfg.nowUs();
      }
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.cleanup();
    }
  }

  /* ---------- 控制 ---------- */

  pausePlayback(): void {
    this.paused = true;
    this.source.flush();
    // 时间锚定：暂停状态下不推进时钟
  }

  resumePlayback(): void {
    this.paused = false;
    // 时钟重新锚定：当前时刻 = streamStartedAtUs + sentCount * AU_US 已经对不上了，
    // 重新锚定 TIME_OFFSET 即可让音箱对齐回来
    this.streamStartedAtUs = this.cfg.nowUs() - this.streamSentCount * AU_US;
    this.timeOffsetUs = this.cfg.nowUs() + this.playbackDelayUs;
    this.sendTimeOffset(this.timeOffsetUs);
  }

  stop(): void {
    this.stopped = true;
    this.source.close();
    this.cleanup();
  }

  setVolume(level: number): void {
    this.ctrl?.setVolume(level);
  }

  pauseSocket(): void {
    this.ctrl?.pause();
  }

  resumeSocket(): void {
    this.ctrl?.resume();
  }

  /**
   * 上报曲目元数据并推给电视。
   *
   * 接受旧的 (title, artist) 或完整的 MiPlayMediaInfo。封面和歌词是电视上
   * 那张播放卡片的主体，缺了它们卡片几乎是空白的。
   */
  setMediaInfo(titleOrInfo: string | MiPlayMediaInfo, artist?: string): void {
    const info: MiPlayMediaInfo = typeof titleOrInfo === 'string'
      ? { title: titleOrInfo, artist: artist ?? '' }
      : titleOrInfo;

    this.mediaTitle = info.title;
    this.mediaArtist = info.artist ?? '';
    // 记下总时长：`status.durationSeconds` 靠它算，本机进度条的总长就是它
    if (typeof info.durationMs === 'number' && info.durationMs > 0) {
      this.mediaDurationMs = info.durationMs;
    }

    const opts = {
      album: info.album,
      durationMs: info.durationMs,
      coverBase64: stripDataUrl(info.coverBase64),
      lyricsBase64: info.lyricsBase64,
    };
    // 记下来：如果这时电视还没 PLAY，等 PLAY 之后再补推一次
    this.pendingMediaOpts = opts;

    this.ctrl?.sendMediaInfo(
      info.title,
      info.artist ?? '',
      this.cfg.identity.sourceName,
      this.ctrl.status.volume ?? 80,
      opts,
    );

    // 封面是否真的带上了，日志里能一眼看出来——没有这行输出就说明渲染侧没取到
    console.log(
      `[miplay] 元数据: ${info.artist ?? ''} - ${info.title}` +
      ` | 封面 ${opts.coverBase64 ? opts.coverBase64.length + ' 字符' : '无'}` +
      ` | 时长 ${info.durationMs ?? 0} ms` +
      ` | 歌词 ${opts.lyricsBase64 ? opts.lyricsBase64.length + ' 字符' : '无'}`,
    );
  }

  /**
   * 切歌 / seek：flush 旧队列 + 重置时钟锚点。
   *
   * `startMs` 是曲目内的起始位置。非 0 时 PTS 从这里起算，
   * TIME_OFFSET 也要跟着平移，否则电视算出来的播放点和进度条对不上。
   */
  seekToStart(startMs = 0): void {
    /*
     * 判断是不是「热 seek」：链路已经 stream 过、电视侧缓冲是热的。
     *
     * 热 seek 不需要重新灌满 runway——那是冷启动才要的
     * （防止电视一开始没数据可播）。重新灌 14 帧等于白白多等 300 ms，
     * 用户拖一下进度条就多卡一下。
     */
    const hot = this.phase === 'streaming' && this.ausWritten > 0;

    this.source.flush();
    this.streamSentCount = 0;
    this.basePositionUs = Math.max(0, startMs) * 1000;
    this.streamStartedAtUs = this.cfg.nowUs();
    this.timeOffsetUs = this.streamStartedAtUs + this.playbackDelayUs;
    this.sendTimeOffset(this.timeOffsetUs);
    this.hotSeek = hot;
    this.pendingReanchor = true;
    // 重新开始：清掉播完标记
    this.finished = false;
    this.sourceEnded = false;

    /*
     * 清掉暂停态。
     *
     * 暂停时切歌 / 拖进度条，`paused` 还留着 true：
     *   - `currentPositionMs()` 直接返回 `lastReportedPositionMs`，位置不动；
     *   - `streamLoop` 里「暂停中：丢掉 AU」会把新推来的 AU 全丢掉；
     *   - `startPositionReporting` 也整个跳过。
     *
     * 表现就是：暂停状态下切歌，新歌一点声音都没有，进度条也不动。
     * seek 是一个明确的「从这里重新开始」的意图，理应解除暂停。
     */
    this.paused = false;

    /*
     * 位置归零，但**不要动 `mediaDurationMs`**。
     *
     * 清位置是必要的：切歌后那一瞬 `lastReportedPositionMs` 还停在上一首
     * 播到的位置（比如 220000），配上新歌的短时长就会读到 100%，
     * 进度条「跳一下到顶」。
     *
     * 但时长**绝对不能清**：拖动进度条走的也是这个方法，
     * 清成 0 之后 `status.durationSeconds` 变成 0，
     * 滑杆失去量程——用户反馈的「进度条拖不动」就是这个。
     *
     * 时长由 `setMediaInfo` 负责更新，切歌时渲染侧会推新的过来；
     * 这中间短暂沿用上一首的时长是安全的，比滑杆卡死好得多。
     */
    this.lastReportedPositionMs = Math.round(Math.max(0, startMs));

    /*
     * 重置 `lastSendUs`。
     *
     * 不重置的话，切歌后 `sourceEnded` 还是 true（旧歌的状态）、
     * `streamSentCount` 已经归零、而 `lastSendUs` 还停在上一首最后
     * 一次送出的时刻。`currentPositionMs()` 会算：
     *
     *     elapsedUs = now - lastSendUs        // 可能好几秒
     *     playingUs = 0 - delay + elapsedUs   // 直接冲到总时长
     *
     * 于是进度条在「0」和「到顶」之间来回跳——用户说的「蹦迪」。
     */
    this.lastSendUs = this.cfg.nowUs();

    console.log(
      `[miplay] 重新锚定时钟，起始位置 ${Math.round(startMs)} ms` +
      `${hot ? '（热 seek，跳过预热）' : '（冷启动，灌 runway）'}`,
    );
  }

  /* ---------- 状态 ---------- */

  get status(): MiPlaySessionStatus {
    return {
      phase: this.phase,
      host: this.targetHost,
      sourceName: this.cfg.identity.sourceName,
      playbackDelayUs: this.playbackDelayUs,
      timeOffsetUs: this.timeOffsetUs,
      ausWritten: this.ausWritten,
      lastPtsUs: this.lastPtsUs,
      error: this.error,
      title: this.mediaTitle,
      artist: this.mediaArtist,
      /*
       * 播放位置和总时长。
       *
       * 没有这两个字段时，渲染侧的 `player.remote.status()` 永远拿到 0，
       * 本机进度条就卡在 00:00——即使电视那边正常在放。
       *
       * 位置用和 `SET_POSITION` 完全相同的算法：已送出的媒体时长减去
       * 还在缓冲里、电视尚未播到的那一段。这样本机显示的位置和电视一致。
       */
      positionSeconds: this.currentPositionMs() / 1000,
      durationSeconds: this.mediaDurationMs > 0 ? this.mediaDurationMs / 1000 : 0,
      /*
       * 暂停状态单独暴露。
       *
       * `phase` 是**连接阶段**（streaming / rtsp_handshake / ...），
       * 暂停时它仍然是 'streaming'——暂停只翻 `paused` 这个标志。
       * 渲染侧要判断「现在在不在放」必须看这个，不能看 phase。
       */
      paused: this.paused,
      /** 这首放完了（所有 AU 送完且都播到了）。 */
      finished: this.finished,
      /** 设备音量，握手后读一次；没读到就是 undefined。 */
      volume: this.ctrl?.status.volume,
      /** 设备元数据，握手后读一次。 */
      deviceInfo: this.ctrl?.status.info,
    };
  }

  /**
   * 渲染侧编码结束（没有更多 AU 了）。
   *
   * 由 IPC 调用。主进程据此判断「这首放完了」。
   */
  markSourceEnded(): void {
    this.sourceEnded = true;
    console.log(`[miplay] 渲染侧编码结束（已送 ${this.ausWritten} AU），等待播完`);
    this.checkFinished();
  }

  /**
   * 判断这首是不是播完了，是就置 `finished`。
   *
   * 条件三条：
   *   1. 渲染侧说没更多 AU 了（`sourceEnded`）；
   *   2. 本地队列已经空了（全送出去了）；
   *   3. 最后一个 AU 也已经播到电视——即「已送出时长 − 缓冲」达到了
   *      这首的时长。
   *
   * 第 3 条不能省：AU 送完不等于播完，电视那边还压着 `playbackDelayUs`
   * 的缓冲没放。
   */
  private checkFinished(): void {
    if (this.finished || !this.sourceEnded) return;
    if (this.source.length() > 0) return;

    // 已经播到的位置（毫秒）
    const playedMs = this.currentPositionMs();
    const totalMs = this.mediaDurationMs;

    // 不知道总时长时，用已送出的时长兜底
    const targetMs = totalMs > 0
      ? totalMs
      : Math.round((this.basePositionUs + this.streamSentCount * AU_US) / 1000) - this.playbackDelayUs / 1000;

    if (playedMs + 100 >= targetMs) {
      this.finished = true;
      console.log(`[miplay] 播完（${playedMs} / ${Math.round(targetMs)} ms）`);
    }
  }

  /**
   * 电视此刻实际播到的位置（毫秒）。
   *
   * = 已送出的媒体时长 − 缓冲深度。
   *
   * 缓冲深度是 `playbackDelayUs`：起播时先灌 runway 个 AU 预热，
   * 之后每帧还提前送出，所以送出去的永远跑在播放点前面。
   */
  private currentPositionMs(): number {
    if (this.paused) return Math.round(this.lastReportedPositionMs);

    /*
     * 刚 seek / 切歌完，还没有任何 AU 送出去。
     *
     * 这时 `streamSentCount === 0`，公式会算出 `basePositionUs - delay`
     * （负数，被钳成 0 或很小的值），而电视那边其实已经从 `startMs`
     * 开始播了。两者对不上，进度条就跳一下。
     *
     * 直接返回起始位置，等第一个 AU 送出后再走正常公式。
     */
    if (this.streamSentCount === 0) {
      return Math.round(this.basePositionUs / 1000);
    }

    const sentUs = this.basePositionUs + this.streamSentCount * AU_US;

    /*
     * AU 送完之后，播放点要按墙钟继续往前走。
     *
     * 只用 `streamSentCount` 的话，最后一个 AU 送出去之后它就冻住了，
     * 播放位置永远停在「总时长 − 缓冲」——差那 800 ms 永远追不上，
     * `checkFinished` 的 `playedMs + 100 >= targetMs` 永远不成立，
     * 自动切下一首就永远不触发。
     *
     * 送完之后改用「最后一次送出时刻 + 已经过去的时间」推算：
     * 电视没有新数据可播，就照着已送出的内容匀速往前放。
     */
    let playingUs = sentUs - this.playbackDelayUs;

    if (this.sourceEnded) {
      // 送完的时刻（墙钟）
      const sentEndedUs = this.basePositionUs + this.streamSentCount * AU_US;
      // 从「送完那一刻的播放点」开始，按真实时间往后走
      const elapsedUs = Math.max(0, this.cfg.nowUs() - this.lastSendUs);
      playingUs = sentEndedUs - this.playbackDelayUs + elapsedUs;
      // 不能超过这首的总时长
      if (this.mediaDurationMs > 0) {
        playingUs = Math.min(playingUs, this.mediaDurationMs * 1000);
      }
    }

    return Math.round(Math.max(0, playingUs) / 1000);
  }

  /* ---------- 清理 ---------- */

  private cleanup(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.rtspKeepaliveTimer) {
      clearInterval(this.rtspKeepaliveTimer);
      this.rtspKeepaliveTimer = null;
    }
    if (this.positionTimer) {
      clearInterval(this.positionTimer);
      this.positionTimer = null;
    }
    try {
      this.source.close();
    } catch { /* ignore */ }
    // 发 CLOSE 命令（让音箱释放 WFD 会话）
    try {
      this.ctrl?.close();
    } catch { /* ignore */ }
    // 等 CLOSE 落地
    setTimeout(() => {
      this.ctrl?.destroy();
      this.rtspSocket?.destroy();
      this.audioSocket?.destroy();
      this.auxSocket?.destroy();
      this.imageSocket?.destroy();
      this.multiAudioSocket?.destroy();
      this.listener?.close();
      this.timerServer?.stop();
      this.phase = 'stopped';
    }, this.cfg.gracefulCloseMs);
  }
}

/* ---------------- 工具 ---------------- */

function clampDelay(us: number): number {
  if (us < MIN_DELAY_US) return MIN_DELAY_US;
  if (us > MAX_DELAY_US) return MAX_DELAY_US;
  return us;
}
