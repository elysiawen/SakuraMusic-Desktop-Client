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

/**
 * 多久收不到对端任何帧就判定设备已退出（毫秒）。
 *
 * 设备正常时每秒回 `SET_POSITION_ACK`、每 5 秒回 `HEARTBEAT_ACK`。
 * 取 15 秒 = 三个心跳周期：足够容忍一次丢包或短暂卡顿，
 * 又不至于让用户对着「明明退了还在放」等太久。
 */
const LIVENESS_TIMEOUT_MS = 15_000;

/**
 * 音频通道写缓冲的背压阈值（字节）。
 *
 * 约 5 秒音频。超过就让推流线程等排空，避免设备消费慢时内存无界增长、
 * 延迟越积越大。
 */
const AUDIO_BACKPRESSURE_BYTES = 256 * 1024;

/** 等 drain 的超时（毫秒）。设备彻底不动时不能把推流线程永久挂住。 */
const AUDIO_DRAIN_TIMEOUT_MS = 3_000;

/**
 * 等 socket 排空写缓冲，带超时。
 *
 * `writable === true` 但设备不消费时，`write()` 只是返回 false 并把数据
 * 堆进内部缓冲——不主动等 `drain` 的话内存会一直涨。
 *
 * 超时后直接返回：调用方会检查 `destroyed` / `writable` 决定是否结束推流。
 */
function waitForDrain(sock: net.Socket, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.off('drain', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    sock.once('drain', finish);
  });
}
const REVERSE_ACCEPT_TIMEOUT_MS = 10_000;

/**
 * 背压水位（AU 数）。渲染进程靠 queueDepth 决定要不要继续编码。
 */

/** 进度上报间隔（毫秒）。参考实现是 1 秒。 */
const POSITION_INTERVAL_MS = 1000;

/** 音量上限（0..100）。Python 参考实现用的是 5，那只是测试环境为了不吵到人。 */
const VOLUME_CAP = 100;

/**
 * 取消静音时的兜底音量。
 *
 * 只在「没有可还原的音量」时用：从没调过音量就点了静音、
 * 或者静音前本来就是 0。否则一律还原用户原来的音量。
 */
const DEFAULT_UNMUTE_VOLUME = 50;

/**
 * 起播前要预热的 AU 数，按可用延迟分档（参考实现同款阈值）。
 *
 * 电视收到第一帧后还要建缓冲、起解码器，只给 3 帧往往来不及，
 * 表现为进度条动了但没声音。
 *
 * ## 为什么从 14/8/5/3 降到 5/4/3/2
 *
 * 原来的大 runway 是在**补偿 TIME_OFFSET 已经过期**：渲染侧要先把整首歌
 * 下载 + 解码完才推第一帧，那时 `start()` 里宣告的起播时刻早就过去了，
 * 设备把 latency 钳到 0、丢掉「本该播过」的帧，只能靠多灌几帧把缓冲
 * 重新垫起来。
 *
 * 现在 `refreshTimeOffsetIfStale()` 会在第一帧真正写出前重发 TIME_OFFSET，
 * 宣告的起播点永远在未来，runway 只需要覆盖设备**解码器启动**那一下。
 * 剩下的余量由 `playbackDelayUs`（800ms）本身提供，不需要再叠 runway。
 *
 * 降下来的直接收益：AU 0 的发送时刻从 `tStart + 298ms` 提前到
 * `tStart + 107ms`，起播快约 190ms。另外进度上报现在按 TIME_OFFSET
 * 反推（见 `currentPositionMs()`），与 runway 取值无关。
 */
function startupRunwayAus(playbackDelayUs: number): number {
  if (playbackDelayUs >= 700_000) return 5;
  if (playbackDelayUs >= 350_000) return 4;
  if (playbackDelayUs >= 200_000) return 3;
  return 2;
}

/**
 * 给 socket 挂上「不会把进程搞崩」的错误处理。
 *
 * ## 为什么必须有
 *
 * Node 的 `net.Socket` 在**没有** `error` 监听时，一旦触发 `error`
 * 事件，会把它当成未捕获异常抛到进程级。Electron 主进程因此弹出一个
 * 原生对话框：
 *
 *     A JavaScript error occurred in the main process
 *     Uncaught Exception: Error: read ECONNRESET
 *         at TCP.onStreamRead (node:internal/stream_base_commons:216:20)
 *
 * 触发条件很常见：**接收端（电视/平板）意外退出、断电、切走 App**，
 * 它那边的 TCP 直接 RST，我们这条 socket 下一次读就 `ECONNRESET`。
 * 这是完全正常的网络事件，不该让整个应用崩掉。
 *
 * ## 为什么不能只挂 `once('error')`
 *
 * 一条 socket 可能连续报多个错（RST 之后写又报 EPIPE）。用 `on` 挂
 * 常驻监听，`once` 只能挡第一下。
 *
 * ## 为什么不是「吞掉就完事」
 *
 * 错误本身仍然要反映到会话状态里：设备都断开了，`phase` 还停在
 * `streaming` 的话，界面会显示「正在播放」但一点声音都没有。
 * 所以回调里顺手标记会话结束，让渲染侧的轮询能收尾。
 *
 * @param sock    要保护的 socket
 * @param onError 记录用回调（通常是 `this.fail(...)`）
 */
function guardSocket(sock: net.Socket, onError: (err: Error) => void): net.Socket {
  sock.on('error', (err: Error) => {
    /*
     * `ECONNRESET` / `EPIPE` 是「对端没了」的正常表现，不用打全栈，
     * 一行就够——用户意外退出时这个会刷屏。
     */
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ECONNRESET' || code === 'EPIPE') {
      console.log(`[miplay] socket 断开（${code}），对端可能已退出`);
    } else {
      console.warn('[miplay] socket 错误:', err.message);
    }
    onError(err);
  });
  return sock;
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
        /*
         * waiter 的包装函数要留一个引用，超时才能从 `waiters` 里摘掉。
         *
         * **之前这里写的是 `waiters.filter((w) => w !== resolve);`，两个错：**
         *
         *   1. `filter` 的返回值被丢弃了——数组本身没有任何变化；
         *   2. `w` 是包装函数，`resolve` 是原始 resolve，`!==` 恒为真。
         *
         * 于是超时的 waiter 永久留在队列里，而它的 `resolved` 已经是 true。
         * `pushAu` 命中它时会认为「有人等着」，于是**这一帧 AU 既不入队
         * 也不交付**，直接被吞掉。
         *
         * `streamLoop` 每轮都调 `nextAu(1000)`，暂停期间每次超时都留一条
         * 残留——暂停 10 分钟约 600 条，恢复后前 600 帧（约 12.8 秒）
         * 音频全部丢失，表现就是「恢复播放后先静音十几秒」。
         */
        const waiter = (au: AacAu | null): void => {
          if (resolved) return;
          resolved = true;
          clearTimeout(timer);
          resolve(au);
        };
        const timer = setTimeout(() => {
          if (resolved) return;
          resolved = true;
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          resolve(null);
        }, timeoutMs);
        waiters.push(waiter);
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
  /**
   * 实际绑定的 UDP 端口。
   *
   * **必须在 `bind()` 里写回。**
   *
   * 之前这里是 `readonly port: number`，构造函数里写死 0，`bind()` 只把
   * 真实端口作为**返回值**给出去，而 `start()` 里的 `await bind()` 把返回值
   * 丢了——于是字段永远是 0。
   *
   * 后果：`rtsp.ts` 的 `m1Options()` 发出
   * `wfd_timer_server_port:<ip>:0`，设备按端口 0 做时钟对齐请求，
   * 永远打不到我们绑定的那个随机端口。整个 TimerServer（含回包逻辑）
   * 都是死代码，WFD 时钟对齐失效。
   */
  port = 0;
  private socket: dgram.Socket;
  private stopped = false;

  constructor(private readonly localIp: string) {
    this.socket = dgram.createSocket('udp4');
  }

  async bind(): Promise<number> {
    return await new Promise<number>((resolve, reject) => {
      this.socket.once('error', reject);
      this.socket.bind(0, this.localIp, () => {
        const a = this.socket.address();
        // 写回字段：RTSP 宣告要用这个值。
        this.port = a.port;
        resolve(a.port);
      });
    });
  }

  start(targetIps: string[]): void {
    /*
     * 常驻 error 监听。
     *
     * `bind()` 里那个 `once('error')` 只覆盖绑定阶段，绑定之后
     * `send()` 失败（网卡消失、ICMP 端口不可达）仍会触发 error，
     * 没有监听就是未捕获异常 → 主进程弹窗。
     */
    this.socket.on('error', (err: Error) => {
      console.log('[miplay] timerServer UDP 错误:', err.message);
    });
    this.socket.on('message', (data, rinfo) => {
      if (this.stopped) return;
      // 只回应目标音箱（或局域网任何请求）
      if (targetIps.length > 0 && !targetIps.includes(rinfo.address)) return;

      // 回 40 字节：前 20 字节原样回显 + 20 字节当前 us（8 字节 big-endian 够了，后面补 0）
      const now = BigInt(Math.floor(performance.now() * 1000)); // µs
      const reply = Buffer.alloc(40);
      data.copy(reply, 0, 0, Math.min(data.length, 20));
      reply.writeBigUInt64BE(now, 20);
      try {
        this.socket.send(reply, rinfo.port, rinfo.address);
      } catch { /* socket 已关 */ }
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
  /**
   * 会话异常结束回调（socket 断开、对端退出）。
   *
   * 由 manager 挂上，用来告诉渲染进程「这台设备断了」，
   * 好弹一条 toast 而不是让界面停在「正在播放」。
   */
  onEnded?: (reason: string) => void;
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
    'nowUs' | 'audioSrc' | 'audioHeaders' | 'volume' | 'onVolumeChanged' | 'onEnded'
  >> & {
    nowUs: () => number;
    audioSrc?: string;
    audioHeaders?: Record<string, string>;
    volume?: number;
    onVolumeChanged?: (volume: number) => void;
    onEnded?: (reason: string) => void;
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
  /**
   * 静音前的音量，取消静音时还原。
   *
   * `undefined` = 还没静音过（或者没有可信的音量可还原）。
   * MiPlay 没有独立静音命令，静音就是把音量设 0，所以必须自己记住原值，
   * 否则取消静音只能猜一个数（之前写死 80，用户调 56 会被炸到 80）。
   */
  private savedVolume?: number;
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
  /**
   * 暂停发生的墙钟时刻（µs）。0 = 当前不在暂停态。
   *
   * 恢复播放时按 `now - pausedAtUs` 平移 TIME_OFFSET，让设备从暂停点
   * 接着播。见 `resumePlayback()` 里的推导。
   */
  private pausedAtUs = 0;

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
      /*
       * **回调必须显式复制。**
       *
       * `this.cfg` 是白名单重建的，不是 `{...cfg}`——漏掉的字段
       * 就是 `undefined`。之前这里漏了 `onEnded`，导致
       * `this.cfg.onEnded?.(...)` 静默不执行：设备断开了、
       * 日志也打了「通知渲染侧」，但渲染侧从来没收到过事件。
       *
       * 这就是「还是会自动往下切歌」的最后一个原因。
       */
      onVolumeChanged: cfg.onVolumeChanged,
      onEnded: cfg.onEnded,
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
        /*
         * 设备侧改了音量，把「静音前的音量」也跟上。
         *
         * 场景：用户用遥控器把电视调到 70 → 点静音 → 点取消静音。
         * 如果 `savedVolume` 还是旧值（比如 30），取消静音会跳回 30，
         * 而不是用户刚在遥控器上设的 70。
         *
         * `v === 0` 不记：那是设备侧静音，不是用户的目标音量。
         */
        if (v > 0) this.savedVolume = v;
        this.cfg.onVolumeChanged?.(v);
      };
      // 用系统网卡枚举拿本机 IP——socket.localAddress 在新版 Node 里
      // 可能 undefined（TCP 刚 connect 完还没完全 bind）或 IPv6 映射
      this.localIp = pickLocalIpFor(this.targetHost);

      this.phase = 'bootstrapping';
      await this.ctrl.bootstrapLegacy(this.cfg.identity);

      // 2. 本地 listener（等反向 TCP）
      this.listener = net.createServer();
      /*
       * listener 本身也可能报错（端口被占、网卡消失）。
       * 不挂的话同样是未捕获异常 → 弹窗。
       */
      this.listener.on('error', (err: Error) => {
        console.warn('[miplay] listener 错误:', err.message);
        this.failFromSocket(err);
      });
      this.listener.listen(0, this.localIp);
      /*
       * **等待 `listening` 必须有失败路径。**
       *
       * 之前这里只有 `once('listening', resolve)`，没有 reject。而
       * `listen()` 失败（`localIp` 在 `pickLocalIpFor` 之后失效——
       * 网卡切换、VPN 断开、或回退到不可绑的地址）走的是 `error` 事件：
       * 上面那个常驻 `error` 监听会调 `failFromSocket`，但这个 promise
       * **永远不 settle**。
       *
       * 后果：`start()` 的 promise 永不返回 → `manager.cast()` 的 await
       * 永不返回 → 渲染侧 `miplay:cast` 永久 pending，UI 卡在「投送中」，
       * 而 `sessions` 里留着一个 `phase='stopped'` 的僵尸会话。
       * 这是最严重的一类挂死。
       */
      await new Promise<void>((resolve, reject) => {
        const onListening = (): void => {
          this.listener?.off('error', onError);
          resolve();
        };
        const onError = (err: Error): void => {
          this.listener?.off('listening', onListening);
          reject(err);
        };
        this.listener?.once('listening', onListening);
        this.listener?.once('error', onError);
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
        this.listener?.once('connection', (s) => {
          clearTimeout(t);
          /*
           * **一 accept 就挂 error 监听。**
           *
           * 这是用户报的 `read ECONNRESET` 弹窗的根源：
           * 接收端（电视/平板）意外退出时 TCP 直接 RST，
           * 我们这条 socket 下一次读就 ECONNRESET。
           *
           * 没有 error 监听的话，Node 会把它当未捕获异常抛到进程级，
           * Electron 主进程弹原生错误框，整个应用看起来像崩了。
           */
          guardSocket(s, (err) => this.failFromSocket(err));
          resolve(s);
        });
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
              this.listener?.once('connection', (ss) => {
                clearTimeout(t);
                guardSocket(ss, (err) => this.failFromSocket(err));
                resolve(ss);
              });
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

      // 9. 起心跳线程（兼存活检测）
      this.heartbeatTimer = setInterval(() => {
        if (this.stopped || !this.ctrl) return;
        /*
         * 存活检测：太久没收到对端任何帧就判定设备已经走了。
         *
         * **这是「接收端退出之后还在往下放」的根治点。**
         *
         * 用户从电视上切走 App 时，电视那边的播放器停了，但 TCP
         * 连接还在——我们继续写音频照样成功，socket 一声不响。
         * `failFromSocket` 永远不会被调用，主进程以为还在正常投送，
         * 一路推到这首结束，`finished` 变 true → 切下一首 → 又推完……
         *
         * 设备正常时每秒回 `SET_POSITION_ACK`、每 5 秒回
         * `HEARTBEAT_ACK`。所以「超过两个心跳周期什么都没收到」
         * 就是明确的异常信号。
         */
        const lastRecv = this.ctrl.lastReceivedAt;
        /*
         * **只看「最后一次收到对端帧」，不能和「最后一次发心跳」取 max。**
         *
         * 之前写的是 `Date.now() - Math.max(lastRecv, lastBeat)`。而
         * `lastBeat` 是**我们发**心跳的时刻，每 5 秒刷新一次——于是
         * `Math.max` 取到的下界恒为「刚刚」，`silentMs` 永远在 5000
         * 附近，**永远不可能超过 15000 的阈值**。
         *
         * 这段存活检测因此是死代码：设备静默退出后不会触发
         * `failFromSocket`，`finished` 照常推进 → 继续自动切歌。
         * 正是用户反复报的「接收端退出之后它还是会往下放」。
         *
         * 正确做法：只比对端。
         *
         *   - `lastRecv > 0`：收到过对端帧，从那一刻起算静默时长；
         *   - `lastRecv === 0`（刚连上，握手帧不走这条路径）：还没基准，
         *     不判死，等第一次收到 ACK 再说。
         *
         * 这样「我刚发完心跳、对端还没来得及回」也不会误判——
         * 因为设备正常时每秒就有一条 `SET_POSITION_ACK`，
         * 15000 的阈值给了 15 个 ACK 周期的余量。
         */
        if (lastRecv > 0) {
          const silentMs = Date.now() - lastRecv;
          if (silentMs > LIVENESS_TIMEOUT_MS) {
            console.log(
              `[miplay] 控制通道 ${Math.round(silentMs / 1000)} 秒无响应，判定设备已退出`,
            );
            this.failFromSocket(new Error('设备无响应（可能已退出播放）'));
            return;
          }
        }
        try {
          /*
           * **心跳必须带当前播放位置。**
           *
           * 参考实现 `web_cast.py:535-537`：
           *
           *     pos = int(STATE.position_ms)
           *     session.set_position(pos)
           *     session.heartbeat(pos)
           *
           * 位置同时走 `SET_POSITION` 和 `HEARTBEAT` 两条路。
           * 之前这里调 `heartbeat()` 不带参，载荷里的 u64 恒为 0——
           * 电视每 5 秒收到一次「播放位置 = 0」，会把自己内部的
           * 播放时钟往回拽，表现出来就是歌词越走越慢、追不上人声。
           */
          this.ctrl.heartbeat(this.currentPositionMs());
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
    /*
     * **握手用的 data 监听器必须在结束后摘掉。**
     *
     * 之前这里是匿名箭头函数，挂上去之后没有任何地方 `off`——而
     * `startRtspKeepalive` 在 TEARDOWN/异常路径里是有 `sock.off('data', ...)`
     * 的，对比之下这里就是漏了。
     *
     * 后果：会话建立后设备持续发 OPTIONS / GET_PARAMETER 保活，
     * `sockBufs[0]` 每收一条就 `Buffer.concat` 一次且**永不消费**
     * （握手结束后没人读它了）→ 内存线性增长；同时每条保活消息
     * 被解析两遍（keepalive 的泵 + 这段死 buffer 各一份）。
     * 长会话几小时足以把主进程内存顶上去。
     *
     * 用具名函数存进数组，握手结束时统一摘除。
     */
    const handshakeListeners: Array<{ sock: net.Socket; fn: (chunk: Buffer) => void }> = [];
    socks.forEach((s, i) => {
      const fn = (chunk: Buffer): void => {
        sockBufs[i] = Buffer.concat([sockBufs[i]!, chunk]);
      };
      s.on('data', fn);
      handshakeListeners.push({ sock: s, fn });
    });

    /** 摘掉握手期的 data 监听器（幂等）。 */
    const detachHandshakeListeners = (): void => {
      for (const item of handshakeListeners.splice(0)) {
        item.sock.off('data', item.fn);
      }
    };

    /*
     * 整个握手包在 try/finally 里：**无论成功还是抛错都要摘监听器**。
     *
     * 失败路径同样重要——握手超时/被拒时 socket 可能还活着（设备只是
     * 不回消息），监听器留着一样会无限累积。
     */
    try {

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
    } finally {
      detachHandshakeListeners();
    }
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
         * **必须挂 guardSocket。**
         *
         * 同文件另外两处 accept（首个连接、后台 acceptRemaining）都挂了，
         * 只有这里漏了。而这条 socket 随后会被对端 RST（设备切走、重连），
         * 没有 `error` 监听就是 Node 进程级未捕获异常 →
         * Electron 弹「A JavaScript error occurred in the main process /
         * read ECONNRESET」。
         *
         * 那正是用户反复报的那个弹窗，从这个 MultiPort 路径漏回来了。
         */
        guardSocket(s, (err) => this.failFromSocket(err));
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

  /**
   * 起播时刻已经过期时，重发 TIME_OFFSET。
   *
   * ## 为什么必须有
   *
   * `start()` 在握手完成那一刻就宣告了「媒体 PTS = base 落在
   * `now + playbackDelayUs`」。但**第一帧 AU 什么时候到，是不受控的**：
   *
   *   渲染侧要 `fetch` 整首歌 → `decodeAudioData` 整首 → 才开始编码。
   *   中转模式下 36 MB FLAC 是几十秒，90 MB 高码率无损是两分多钟。
   *
   * 等第一帧到达时，我们宣告的那个起播点已经**过期几十秒**。设备算出来的
   * latency 是负数，只能钳到 0，然后把「本该早就播过」的帧丢掉——用户听到
   * 的是「投送成功，但从第 7~8 秒开始播，进度条还在 0」。
   *
   * 而且 `streamLoop` 的 pacing 目标时刻也停在几十秒前，
   * `waitMs` 恒为负 → 前 `staleSeconds * 46` 帧**完全无节流**地灌进
   * socket（60 秒 = 2800 帧 ≈ 2.9 MB），一股脑塞给设备。
   *
   * ## 修法
   *
   * 第一帧真正写出**之前**，检查宣告的起播点还剩多少余量。不够就让
   * `tStart` / `timeOffsetUs` 一起挪到现在，重新宣告一次。设备收到的是
   * 一个指向未来的起播点，正常按 latency 排程，不丢帧、不跳播。
   *
   * 只在 `streamSentCount === 0` 时做（即 `start()` / `seekToStart()` 之后
   * 的第一帧）。**流中途饿死不重锚**：那时设备可能已经播过去一段，
   * 改 TIME_OFFSET 会让它把已经播过的内容重新排程，表现是进度条往回跳。
   * 中途饿死由背压 + drain 兜底（见 `AUDIO_BACKPRESSURE_BYTES`）。
   *
   * @returns 是否重锚了。调用方据此重置 pacing 基准。
   */
  private refreshTimeOffsetIfStale(): boolean {
    if (this.streamSentCount !== 0) return false;

    /*
     * 暂停中不重锚。
     *
     * 暂停时 `streamLoop` 在取帧之前就 continue 了，理论上走不到这里；
     * 但 `pause()` 与「第一帧恰好被取出来」之间存在一个窗口——那时
     * `timeOffsetUs` 还停在暂停前的值，按下面的判断会被算成「已过期」
     * 并重锚，等于把用户的暂停点往后推。`resumePlayback()` 会用
     * `pausedAtUs` 做正确的平移，这里不要抢它的活。
     */
    if (this.paused) return false;

    const nowUs = this.cfg.nowUs();
    /*
     * 余量门槛取 `playbackDelayUs` 的一半，下限 250ms。
     *
     * 健康路径下第一帧在 `anchor + runway * AU_US` 写出（约 107ms），
     * 此时余量是 `delay - 107ms ≈ 693ms`，远超门槛，不会误触发。
     * 只有真的等了几百毫秒以上才重锚。
     */
    const minLeadUs = Math.max(250_000, Math.floor(this.playbackDelayUs / 2));
    const leadUs = this.timeOffsetUs - nowUs;
    if (leadUs >= minLeadUs) return false;

    /*
     * 重锚：起播点 = 现在 + 完整起播延迟。
     *
     * `streamStartedAtUs` 和 `timeOffsetUs` 一起挪，保持
     * 「timeOffsetUs = streamStartedAtUs + playbackDelayUs」这个不变式——
     * `seekToStart()` / `resumePlayback()` 也依赖它。
     */
    this.streamStartedAtUs = nowUs;
    this.timeOffsetUs = nowUs + this.playbackDelayUs;
    this.sendTimeOffset(this.timeOffsetUs);

    console.log(
      `[miplay] 起播点已过期 ${Math.round(-leadUs / 1000)} ms，` +
      `重发 TIME_OFFSET → now+${Math.round(this.playbackDelayUs / 1000)} ms`,
    );
    return true;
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
      `按 TIME_OFFSET 反推设备实际播放点）`,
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

      /** seek / 恢复后重置节奏基准。热 seek 把 runway 降到 2。 */
      const reanchor = (): void => {
        runway = this.hotSeek ? 2 : startupRunwayAus(this.playbackDelayUs);
        /*
         * **`tStart` 必须减掉当前的 `streamSentCount`。**
         *
         * 节奏公式是 `targetMs = tStart + (index + runway) * AU_US / 1000`，
         * 里面的 `index` 是**绝对**的已送帧数。
         *
         * 之前这里直接写 `tStart = Date.now()`，只有 `index === 0` 时才成立：
         *
         *   - **seek**：`seekToStart()` 把 `streamSentCount` 清零 → 正常；
         *   - **暂停恢复**：`streamSentCount` 保持不变（比如 30 秒处是 1400）
         *     → `targetMs = now + (1400 + runway) * 21.33ms ≈ now + 30 秒`
         *     → `waitMs` 恒为 30000 左右，被 `Math.min(waitMs, 200)` 截成
         *     每帧等 200 ms。
         *
         * 后果：恢复后推流速度从 46 AU/s 掉到 **5 AU/s**，电视的缓冲
         * 半分钟内就被抽干 → 声音一卡一卡，卡到缓冲耗尽再慢慢补回来
         * （用户说的「卡一段时间就恢复」）。
         *
         * 减去 `streamSentCount` 之后：
         *   `targetMs = now - index*AU + (index + runway)*AU = now + runway*AU`
         * 即「从现在开始，留 runway 帧预热」——和冷启动完全一致。
         * 冷启动和 seek 时 `streamSentCount === 0`，行为不变。
         */
        tStart = Date.now() - this.streamSentCount * AU_US / 1000;
        if (this.hotSeek) {
          console.log(`[miplay] 热 seek：runway 降到 ${runway} AUs`);
        }
      };

      while (!this.stopped) {
        /*
         * **暂停中不要消费队列。**
         *
         * 之前是先 `nextAu()` 取一帧、发现 `paused` 再 `source.flush()`
         * 丢掉整个队列。两个后果：
         *
         *   1. **队列被抽干**。恢复时主进程无帧可送，要等渲染侧解除
         *      `suspend` 重新编码才有数据；这段空窗期电视的缓冲被放空，
         *      恢复后先卡一两秒才出声——用户说的「恢复后一卡一卡的」。
         *   2. 已经编码好的 AU 被整批丢弃，恢复后音频内容有缺口。
         *
         * 改成在取帧**之前**就等待：队列原样保留，恢复后立刻能续上。
         * 暂停期间也不调 `checkFinished()`——暂停不该判播完。
         */
        if (this.paused) {
          await new Promise((r) => setTimeout(r, 100));
          continue;
        }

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

        /*
         * 第一帧写出前校验起播点。
         *
         * 渲染侧要先把整首歌下载 + 解码完才推第一帧（见
         * `useMiPlayCapture.ts` 的文件头），中转模式下这一步是几十秒。
         * 不重锚的话，`start()` 里宣告的起播点已经过期，设备丢掉
         * 「本该播过」的帧从中间开始播，而 pacing 目标时刻也停在过去，
         * 前几千帧无节流灌进 socket。见 `refreshTimeOffsetIfStale()`。
         */
        if (this.refreshTimeOffsetIfStale()) {
          // 起播点挪了，pacing 基准跟着挪：从现在开始留 runway 帧。
          tStart = Date.now() - this.streamSentCount * AU_US / 1000;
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
        /*
         * 写之前先确认通道还活着。
         *
         * **socket 被 destroy 之后 `write()` 不抛异常**——它返回 false 并把
         * 数据塞进内部缓冲。设备已断开时这个缓冲无界增长，而
         * `while (!this.stopped)` 还在按节奏空转，主进程被拖到「未响应」。
         *
         * **必须走 `failFromSocket`，不能只 `break`。**
         *
         * 只设 `this.stopped` 的话循环是停了，但渲染侧一无所知：
         * `onEnded` 没被调用 → 没有 `session-ended` 事件 →
         * 没有 `lost` 标记 → 播放器把「停了」当成「这首放完了」，
         * 继续切下一首。用户看到的就是「还是会自动往下切歌」。
         *
         * `failFromSocket` 内部有幂等守卫，和 `ECONNRESET` 撞上也不会重复处理。
         */
        if (!out || out.destroyed || !out.writable) {
          console.log('[miplay] 音频通道已断开，结束推流');
          this.failFromSocket(new Error('音频通道已断开'));
          break;
        }
        for (const frame of interleaveFrames) {
          try {
            out.write(frame);
          } catch (err) {
            /*
             * 真的抛了（EPIPE 等）说明对端没了。
             *
             * 同样必须走 `failFromSocket`：只置 `stopped` 的话循环
             * 停了但渲染侧不知道，播放器会继续切下一首。
             */
            console.log(`[miplay] 音频写入失败（${(err as Error).message}），结束推流`);
            this.failFromSocket(err instanceof Error ? err : new Error(String(err)));
            break;
          }
        }
        if (this.stopped) break;

        /*
         * **背压：写缓冲积太多就等排空。**
         *
         * `writable === true` 但设备不消费时，`write()` 返回 false 只是
         * 提示，数据照样堆进内部 `writableLength`。设备解码卡顿或 Wi-Fi
         * 拥塞时（TCP 没断），内存会随投送时长线性增长
         * （46 AU/s × ~1KB × 积压秒数），播放延迟也持续累积——
         * 而下面基于墙钟的 pacing 会让它越积压越提前送，形成正反馈。
         *
         * 阈值 256KB 大约是 5 秒音频，超过就等 drain（带超时，
         * 免得设备彻底不动时把推流线程永久挂住）。
         */
        if (out.writableLength > AUDIO_BACKPRESSURE_BYTES) {
          await waitForDrain(out, AUDIO_DRAIN_TIMEOUT_MS);
          if (out.destroyed || !out.writable) {
            console.log('[miplay] 音频通道在等待排空时断开，结束推流');
            this.failFromSocket(new Error('音频通道已断开'));
            break;
          }
        }

        this.streamSentCount++;
        this.ausWritten++;
        this.lastSendUs = this.cfg.nowUs();
      }
    } catch (err) {
      /*
       * **catch 里也要通知渲染侧。**
       *
       * 之前这里只 `this.error = ...; this.cleanup();`——不置 `stopped`、
       * 不置 `phase`、**不调 `onEnded`**。
       *
       * 后果：`packetizeAu` / `prependAdts` 抛错（比如 AU 超过 ADTS 的
       * 13 位长度上限）时推流线程静默死掉，渲染侧收不到 `session-ended`，
       * 播放器把它当成「这首放完了」继续切歌。会话处于「半死」状态，
       * 只能靠 500ms 后 `phase='stopped'` 兜底。
       *
       * 走 `failFromSocket` 就能复用同一条收尾路径（内部有幂等守卫）。
       */
      this.failFromSocket(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /* ---------- 控制 ---------- */

  pausePlayback(): void {
    this.paused = true;
    /*
     * 记下暂停时刻，恢复时按这段时长平移 TIME_OFFSET。
     *
     * 见 `resumePlayback()` 里的推导：暂停时长是唯一需要补回的量。
     */
    this.pausedAtUs = this.cfg.nowUs();
    /*
     * **不要 `source.flush()`。**
     *
     * 之前暂停时把整个 AU 队列清空，恢复时主进程无帧可送，要等渲染侧
     * 重新编码才有数据。这段空窗期电视的缓冲被放空，恢复后先卡一两秒
     * 才出声，而且音频内容有缺口。
     *
     * 暂停的语义是「停在这里，等着继续」，不是「丢掉已经准备好的数据」。
     * `streamLoop` 会在 `paused` 时原地等待，队列原样保留。
     */
  }

  /**
   * 恢复播放：把 TIME_OFFSET 按**暂停时长**平移，让设备从暂停点接着播。
   *
   * ## 为什么是「平移」而不是「重新起算」
   *
   * `TIME_OFFSET` 的语义是「媒体 PTS = base 落在哪个墙钟时刻」，设备据此
   * 算自己此刻该播到哪儿：
   *
   *     位置 = base + (now - timeOffsetUs)
   *
   * 暂停期间媒体时间不推进、墙钟照走。如果**不**动 `timeOffsetUs`，
   * 设备会认为「已经过了暂停的那两分钟」，把位置算到暂停点之后两分钟去
   * ——它要么跳过一大段，要么因为算出的位置超过了已收到的内容而卡住。
   *
   * 所以要平移，平移量正好是暂停时长：
   *
   *     timeOffsetUs += (now - pausedAtUs)
   *
   * 平移之后 `位置 = base + (now - timeOffsetUs)` 恒等于暂停那一刻的位置，
   * 播放点连续、不跳、不回退。
   *
   * ## 之前两种写法为什么都不对
   *
   * 1. `streamStartedAtUs = now - sentCount*AU` + `timeOffsetUs = now + delay`
   *
   *    两行互不相干，`timeOffsetUs - streamStartedAtUs` 变成
   *    `sentCount*AU + delay`。暂停在 30 秒处时这个差是 30 秒 + 800ms，
   *    设备算出的位置整体偏 30 秒——它收到的新 TIME_OFFSET 等于在说
   *    「base 从现在+800ms 才开始播」，也就是「回到曲首重新来」。
   *
   * 2. 照 1 的思路但保持不变式（`timeOffsetUs = streamStartedAtUs + delay`）
   *
   *    位置变成 `base + sentCount*AU - delay`，比暂停点**倒退 800ms**。
   *    设备会把缓冲里已经播过的 800ms 重放一遍——用户听到「恢复时重复
   *    了一小段」。
   *
   * 平移法没有这两个问题：它只补回暂停时长，其余基准一律不动。
   */
  resumePlayback(): void {
    this.paused = false;

    const nowUs = this.cfg.nowUs();
    /*
     * 没有暂停基准（从没暂停过、或暂停与恢复之间被 seek 打断）就跳过平移。
     *
     * `seekToStart()` 会把 `paused` 清成 false 并自己重设 TIME_OFFSET，
     * 那种情况下 `pausedAtUs` 已经过期，再用它平移等于多补一段时间。
     */
    if (this.pausedAtUs > 0) {
      const pausedUs = Math.max(0, nowUs - this.pausedAtUs);
      this.pausedAtUs = 0;
      if (pausedUs > 0) {
        // 两条时间轴一起平移，维持 timeOffsetUs = streamStartedAtUs + delay
        this.streamStartedAtUs += pausedUs;
        this.timeOffsetUs += pausedUs;
        this.sendTimeOffset(this.timeOffsetUs);
        console.log(
          `[miplay] 恢复播放：TIME_OFFSET 平移 ${Math.round(pausedUs / 1000)} ms`,
        );
      }
    }

    /*
     * **重置 `lastSendUs`。**
     *
     * 它只在真正写出一帧时才更新，暂停期间完全冻结。`checkFinished()`
     * 用「最后一个 AU 送出之后过了多久」判播完，不重置的话暂停两分钟
     * 再恢复，那个时长会凭空多出两分钟——恢复瞬间就被判成「播完」，
     * 直接切下一首。
     */
    this.lastSendUs = nowUs;

    /*
     * 恢复时**不要**按冷启动灌满 runway。
     *
     * 暂停期间 `streamLoop` 原地等待、队列原样保留，所以恢复那一刻
     * socket 里还压着暂停前没送完的 AU（稳态下约 800ms）。设备侧缓冲
     * 也是满的。给满 runway 等于在已有积压之上再灌 5 帧，设备侧表现为
     * 「先静一下，然后猛地出声」。
     *
     * 恢复本质上是「接着上次的位置继续」，和热 seek 一样是热路径：
     * 缓冲还在，只留最小 runway 让 pacing 立刻追上。
     */
    this.hotSeek = true;
    this.pendingReanchor = true;
  }

  stop(): void {
    this.stopped = true;
    this.source.close();
    this.cleanup();
  }

  setVolume(level: number): void {
    /*
     * 用户直接设音量时，把「静音前的音量」也更新掉。
     *
     * 场景：静音（savedVolume = 56）→ 用户直接拖滑杆到 30（静音态下拖滑杆
     * 是常见操作，他想调到 30 听）。此时如果不更新，再点「取消静音」会跳回
     * 56，和用户刚设的 30 打架。
     *
     * 设成 0 时不更新——那是静音本身的效果，不是用户的「目标音量」。
     */
    if (level > 0) this.savedVolume = level;
    this.ctrl?.setVolume(level);
  }

  /**
   * 静音 / 取消静音。
   *
   * MiPlay 协议**没有**独立的静音命令——`SET_VOLUME(0x000c)` 只有音量值。
   * 所以「静音」就是把音量设成 0，这是参考实现的做法。
   *
   * **取消静音要回到静音前的音量，不能写死一个数。**
   *
   * 之前 `manager.setMuted()` 直接 `setVolume(muted ? 0 : 80)`，
   * 用户把音量调到 56 再点静音、再点回来，音量变成 80——
   * 比原来还大，耳朵会被炸一下。
   *
   * 这里记住「静音那一刻的音量」，取消静音时还原。
   * 记住的是**静音前最后一次已知音量**，来源有两个：
   *   - `ctrl.status.volume`（握手时 GET_VOLUME 读到的，之后每次 setVolume 同步）
   *   - 设备用遥控器改音量时推的 NOTIFY（`onVolumeChanged`）
   *
   * 边界：
   *   - 静音前音量本来就是 0：还原成 0 等于没反应，回落到默认值。
   *     否则用户点两次音量图标都是静音，看起来像坏了。
   *   - 重复点静音：不覆盖已记住的值。否则第二次静音会把 `savedVolume`
   *     记成 0，再取消静音就回到默认值了。
   */
  setMuted(muted: boolean): void {
    const current = this.ctrl?.status.volume;
    if (muted) {
      /*
       * 已经在静音态就不要再记一次。
       *
       * `current` 此时是 0，记下来会让取消静音还原成 0（等于没恢复）。
       */
      if (current !== 0) {
        this.savedVolume = current ?? this.savedVolume;
      }
      this.ctrl?.setVolume(0);
      return;
    }

    /*
     * 取消静音：还原到静音前的音量。
     *
     * `savedVolume` 没值（从没调过音量就点了静音）或者本来就是 0 时，
     * 回落到 `DEFAULT_UNMUTE_VOLUME`——总得让用户听见声音。
     */
    const restore = this.savedVolume && this.savedVolume > 0
      ? this.savedVolume
      : DEFAULT_UNMUTE_VOLUME;
    this.ctrl?.setVolume(Math.max(0, Math.min(VOLUME_CAP, restore)));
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
   *
   * ## `anchorUs`：多设备同步的关键
   *
   * 不传的话取 `nowUs()`，也就是「这台设备自己收到指令的那一刻」。
   * 多设备时每台各取各的，差值就是 IPC 往返 + 事件循环 + socket 写入
   * 的抖动，实测切歌能差出几百毫秒、追加设备能差出两三秒。
   *
   * 传进来则所有设备用同一个基准，`TIME_OFFSET` 完全相同，
   * 播放位置也就完全相同。
   *
   * 锚点必须是**主进程** `performance.now() * 1000` 的基准——
   * 渲染进程是另一个进程的单调时钟，数值不可比。
   */
  seekToStart(startMs = 0, anchorUs?: number): void {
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
    /*
     * 用统一锚点，没有才退回当前时刻。
     *
     * 这里不要加 `playbackDelayUs` 之外的东西：锚点的语义是
     * 「媒体 PTS=0 对应哪个墙钟时刻」，而 `timeOffsetUs` 是
     * 「开始播放对应哪个墙钟时刻」。两者的关系就是差一个
     * 起播延迟，其余各设备完全一致。
     */
    this.streamStartedAtUs = anchorUs ?? this.cfg.nowUs();
    this.timeOffsetUs = this.streamStartedAtUs + this.playbackDelayUs;
    this.sendTimeOffset(this.timeOffsetUs);
    this.hotSeek = hot;
    this.pendingReanchor = true;
    // 重新开始：清掉播完标记
    this.finished = false;
    this.sourceEnded = false;
    /*
     * 清掉暂停基准。
     *
     * seek 是一个明确的「从这里重新开始」，下面还会把 `paused` 清成 false。
     * `pausedAtUs` 留着的话，下次 `resumePlayback()` 会拿一个过期时刻去
     * 平移 TIME_OFFSET——多补上「暂停到 seek 之间」那段时间。
     */
    this.pausedAtUs = 0;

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
    /*
     * **暂停中不判播完。**
     *
     * 暂停时 `currentPositionMs()` 返回冻结的 `lastReportedPositionMs`，
     * 而 `sourceEnded` 可能是真的（这首的 AU 已经全部编码推完，用户
     * 恰好在最后几秒按了暂停）。此时如果位置恰好接近曲尾，就会立刻
     * 判「播完」→ 切下一首——用户按的是暂停，看到的是跳歌。
     *
     * 恢复之后 `streamLoop` 会重新走这条判断，那时时钟已经锚定好了。
     */
    if (this.paused) return;

    // 已经播到的位置（毫秒）
    const playedMs = this.currentPositionMs();
    const totalMs = this.mediaDurationMs;

    /*
     * 目标位置：以**实际送出的内容末端**为准，元数据时长只做兜底。
     *
     * `base + sentCount * AU` 是「我们真的编码并推出去了多少音频」，
     * 这是地面真相。`mediaDurationMs` 来自渲染侧上报的
     * `<audio>.duration`，它和实际解码出来的帧数会差几百毫秒，偶尔
     * 差得更多（上游元数据不准、试听片段、格式边界）。
     *
     * 两个方向都出过问题：
     *
     * - 元数据**偏大**（说 300 秒、实际只有 280 秒）：`playedMs` 是按
     *   墙钟推的，它会一路涨到 300 秒。用户在 280 秒处就听完了，
     *   剩下 20 秒对着静音等自动切歌。
     * - 元数据**偏小**：还没播完就判「播完」，结尾被切掉。
     *
     * 用送出的末端就都不成立：它精确等于音频内容结束的位置。
     */
    const sentEndMs = Math.round(
      (this.basePositionUs + this.streamSentCount * AU_US) / 1000,
    );
    const targetMs = sentEndMs > 0 ? sentEndMs : totalMs;

    /*
     * **最后一个 AU 送出后，至少还要过一个 AU 时长才算播完。**
     *
     * `currentPositionMs()` 按 TIME_OFFSET 反推，而那个基准是「设备开始播
     * base 的时刻」。最后一个 AU 刚写进 socket 时，设备还没收到它——
     * 时钟抖动（`nowUs` 精度、socket 缓冲、调度延迟）完全可能让反推值
     * 提前一点点越过 `sentEnd`，于是这首在**最后一帧还没播**的时候就被
     * 判成播完，自动切下一首。
     *
     * 用户听到的是「结尾被切掉半个字」。加这一道下限既不需要额外状态，
     * 也不会拖慢正常路径：AU 送出到播完本来就隔着
     * `playbackDelayUs - runway * AU_US ≈ 693ms`。
     */
    if (this.lastSendUs > 0 && this.cfg.nowUs() - this.lastSendUs < AU_US) return;

    if (playedMs + 100 >= targetMs) {
      this.finished = true;
      console.log(`[miplay] 播完（${playedMs} / ${Math.round(targetMs)} ms）`);
    }
  }

  /**
   * 电视此刻播到的位置（毫秒）。
   *
   * ## 用「发给设备的 TIME_OFFSET」反推，不要用帧数
   *
   * `TIME_OFFSET` 的语义是「媒体 PTS = basePositionUs 落在哪个墙钟时刻」。
   * 我们把它发给设备，设备就按这个基准排程播放。所以设备此刻播到哪儿，
   * 就是这一个式子：
   *
   *     播放位置 = base + (now - timeOffsetUs)
   *
   * 这是**唯一**和设备的实际行为对得上的算法：它只依赖我们已经宣告出去
   * 的那个值，seek / 暂停恢复 / 多设备统一锚点全都自动跟着走。
   *
   * ## 之前两种写法为什么都不对
   *
   * 1. `sentUs = base + streamSentCount * AU_US`（直接上报已送出的 PTS，
   *    参考实现 `web_cast.py:524` 就是这么写的）：
   *    送出永远跑在播放前面。稳态下超前量正好是
   *    `playbackDelayUs - runway * AU_US`，800ms - 107ms ≈ **693ms**。
   *    进度条和歌词因此整体快半拍。
   *
   * 2. `sentUs - playbackDelayUs`：
   *    又额外多扣了 `runway * AU_US`（原来 runway=14 时是 298ms），
   *    从「快 693ms」翻成「慢 298ms」——这就是当时记下的
   *    「歌词整体滞后、整首固定偏移」。
   *
   * 两个式子的共同毛病是都从**发送侧**推算，而设备的真实进度只由
   * 我们宣告的 TIME_OFFSET 决定。改成从 timeOffsetUs 反推之后，
   * 偏差恒为 0，与 runway / delay / 网速都无关。
   *
   * ## 上下钳位
   *
   * - **下界 `base`**：seek 之后设备要等到 `anchor + delay` 才起播，
   *   这段窗口里 `now - timeOffsetUs` 是负的，不能把进度条拖到起点之前。
   * - **上界 `base + sentCount * AU`**：不能报出还没送出去的内容。
   *
   * 上界始终是「已送出内容的末端」，送完之后它就固定在音频真实结尾。
   * `checkFinished()` 用同一个值当目标，两边天然一致——详见那里的说明。
   */
  private currentPositionMs(): number {
    if (this.paused) return Math.round(this.lastReportedPositionMs);

    /*
     * 刚 seek / 切歌完，还没有任何 AU 送出去。
     *
     * 这时直接返回起始位置：设备那边还没起播，走下面的公式会算出
     * `base - delay` 之类的负数，进度条会跳一下。
     */
    if (this.streamSentCount === 0) {
      return Math.round(this.basePositionUs / 1000);
    }

    // 设备按 TIME_OFFSET 排程：它此刻播到的媒体时间。
    const playedUs = this.basePositionUs + (this.cfg.nowUs() - this.timeOffsetUs);

    /*
     * 上界：**已送出内容的末端**，无论这首送完没有。
     *
     * 这个值就是「我们真的编码并推出去了多少音频」，是地面真相：
     *
     * - 没送完时，它随 `streamSentCount` 增长，进度条不会跑到编码前面；
     * - 送完之后它固定下来，正好等于音频内容的真实结尾。
     *
     * ## 为什么不用 `mediaDurationMs` 封顶
     *
     * 那是渲染侧上报的 `<audio>.duration`，和实际解码出来的帧数会差
     * 几百毫秒，偶尔差得更多（上游元数据不准、试听片段、格式边界）。
     *
     * 用它封顶会踩一个死锁：元数据比实际**小**的时候（说 280 秒、
     * 实际推出 300 秒），位置被卡在 280 秒，而 `checkFinished()` 的
     * 目标是送出末端的 300 秒——`playedMs` 永远追不上，这首永远判不出
     * 「播完」，自动切歌彻底卡死。
     *
     * 用送出末端就两边天然一致：位置最多走到内容结束，
     * `checkFinished()` 也以那里为目标。
     */
    const upperUs = this.basePositionUs + this.streamSentCount * AU_US;

    const clampedUs = Math.min(Math.max(playedUs, this.basePositionUs), upperUs);
    return Math.round(clampedUs / 1000);
  }

  /* ---------- 清理 ---------- */

  /**
   * socket 层出错（对端退出、RST、写失败）时把会话标记为结束。
   *
   * 不抛异常、不 `throw`：这是正常的网络事件，往上抛会变成未捕获异常，
   * Electron 主进程直接弹原生错误框（用户截图里那个）。
   *
   * 但也不能什么都不做——设备都断开了，`phase` 还停在 `streaming`
   * 的话，界面显示「正在播放」却一点声音都没有，用户只能手动退出。
   *
   * 所以：记下错误原因 + 切到 `stopped` + 清理资源。渲染侧的轮询
   * 读到 `stopped` 后会正常收尾（退出投放、恢复本机声音）。
   *
   * 用 `stopped` 而不是 `error`：对端主动退出是「放完了」的语义，
   * 不该在界面上报错。真需要区分时看 `this.error` 的文案。
   */
  private failFromSocket(err: Error): void {
    // 已经结束的会话不要重复清理（一条 socket 可能连报多个错）
    if (this.stopped || this.phase === 'stopped' || this.phase === 'error') {
      console.log(
        '[miplay] failFromSocket 被守卫挡掉（会话已结束）:',
        err.message,
        'stopped=',
        this.stopped,
        'phase=',
        this.phase,
      );
      return;
    }
    console.log('[miplay] failFromSocket 触发:', err.message, '→ 通知渲染侧');

    const code = (err as NodeJS.ErrnoException).code;
    this.error = code ? `${code}: ${err.message}` : err.message;
    /*
     * **`stopped` 必须置位，不能只改 `phase`。**
     *
     * `streamLoop()` 的主循环是 `while (!this.stopped)`，只认这个字段。
     * 之前这里只设了 `phase = 'stopped'`，`stopped` 还是 `false`——
     * 循环永远不退出，而它的退避只有 200ms 上限，于是主进程被
     * 一个空转的 while 卡死（界面「未响应」）。
     *
     * 表现为：设备退出 → 不弹错误框了（socket 层挡住了），
     * 但整个应用失去响应。比原来的弹窗更糟。
     */
    this.stopped = true;
    this.phase = 'stopped';
    this.cleanup();

    /*
     * 通知渲染进程。
     *
     * 用「设备已断开」而不是原始错误码：用户不需要知道 ECONNRESET
     * 是什么，只需要知道「电视那边断了」。
     */
    try {
      this.cfg.onEnded?.(
        code === 'ECONNRESET' || code === 'EPIPE'
          ? '设备已断开连接'
          : `设备连接中断（${code ?? err.message}）`,
      );
    } catch { /* 回调本身出错不影响清理 */ }
  }

  /** `cleanup()` 是否已经跑过。见该方法里的说明。 */
  private cleanedUp = false;

  /** 延迟收尾的定时器；`cleanup()` 里要能取消它。 */
  private cleanupTimer: NodeJS.Timeout | null = null;

  private cleanup(): void {
    /*
     * **幂等。**
     *
     * `stop()` 和 `failFromSocket()` 都会调这里，而两者可能接连发生
     * （设备异常退出 → `failFromSocket` → 渲染侧再走一次 release）。
     * 不判重的话每次调用都会**再发一遍 CLOSE**、**再起一个 500ms 定时器**，
     * 而且定时器句柄不保存、之后无法取消。
     *
     * 后果：
     *   - 重复 CLOSE / 重复 destroy；
     *   - `phase` 被延迟覆盖（见下面 `cleanupTimer` 里的说明）；
     *   - 定时器泄漏，进程退出前一直持有 socket 引用。
     */
    if (this.cleanedUp) return;
    this.cleanedUp = true;

    // 万一上一轮还留着一个待执行的收尾（理论上被上面的守卫挡住，这里兜底）。
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }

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
    this.cleanupTimer = setTimeout(() => {
      this.cleanupTimer = null;
      this.ctrl?.destroy();
      this.rtspSocket?.destroy();
      this.audioSocket?.destroy();
      this.auxSocket?.destroy();
      this.imageSocket?.destroy();
      this.multiAudioSocket?.destroy();
      this.listener?.close();
      this.timerServer?.stop();
      /*
       * **不要把 `error` 覆盖成 `stopped`。**
       *
       * `start()` 失败时先置 `phase = 'error'`，500ms 后被这里无条件改成
       * `'stopped'`，错误态就被吞了——`this.error` 的文案还在，但
       * `phase` 已经不是 `error`，界面和轮询都会把它当成正常结束。
       */
      if (this.phase !== 'error') this.phase = 'stopped';
    }, this.cfg.gracefulCloseMs);
  }
}

/* ---------------- 工具 ---------------- */

function clampDelay(us: number): number {
  if (us < MIN_DELAY_US) return MIN_DELAY_US;
  if (us > MAX_DELAY_US) return MAX_DELAY_US;
  return us;
}
