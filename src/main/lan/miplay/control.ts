/**
 * 小米妙播 8899 控制会话。
 *
 * 三个阶段：Legacy 认证 bootstrap → preparePlayback → send_open + 反向连接等待。
 * 之后进入运行期：控制通道保持长连接，心跳 + 音量 + 暂停/恢复 都走这条 TCP。
 *
 * 命令号（来自 commands.rs）：
 *   OPEN 0x0000  CLOSE 0x0002  PAUSE 0x0004  PAUSE_ACK 0x0005
 *   RESUME 0x0006  RESUME_ACK 0x0007
 *   SET_VOLUME 0x000c  SET_VOLUME_ACK 0x000d
 *   GET_VOLUME 0x000e  GET_VOLUME_ACK 0x000f
 *   SET_MEDIA_INFO 0x0012  SET_MEDIA_INFO_ACK 0x0013
 *   GET_MEDIA_INFO 0x0014  GET_MEDIA_INFO_ACK 0x0015
 *   HEARTBEAT 0x001a  HEARTBEAT_ACK 0x001b
 *   GET_STATE 0x001c  GET_STATE_ACK 0x001d
 *   GET_DEVICE_INFO 0x001e  GET_DEVICE_INFO_ACK 0x001f
 *   NOTIFY 0x0022
 *   LEGACY_CHALLENGE 0x0028  LEGACY_CHALLENGE_ACK 0x0029
 *   NATIVE_VERSION 0x0036  NATIVE_VERSION_ACK 0x0037
 *   GET_MIRROR_MODE 0x0034  GET_MIRROR_MODE_ACK 0x0035
 *   SET_PLAY_SOURCE 0x0040  SET_PLAY_SOURCE_ACK 0x0041
 *   SET_LOCAL_DEVICE_INFO 0x0058  SET_LOCAL_DEVICE_INFO_ACK 0x0059
 */

import net from 'node:net';
import { CONTROL_PORT } from './discovery.js';
import {
  isValidLegacyChallenge,
  legacyChallengeResponse,
  deriveAuthKey,
  DirectionalCipher,
  opackWrap,
  opackUnwrap,
  newAuthMsg,
  hmacAuthBuf,
  SAFETY_INFO_OFFER,
  SAFETY_ENVELOPE_PREFIX,
} from './auth.js';
import {
  encodeFrame,
  decodeFrame,
  textFrame,
  emptyFrame,
  encodeVolume,
  decodeVolumeAck,
  decodeNotify,
  decodeKv,
  MAX_PAYLOAD,
  type MiPlayFrame,
} from './frame.js';

/* ---------------- 命令号 ---------------- */

/** 音量上限。协议里音量是 0..100，超出的值设备不接受。 */
const VOLUME_CAP = 100;

/**
 * Legacy 阶段的协议版本（带结尾 NUL）。
 *
 * **注意和 Safety 版本区分开**，这是两套不同的字符串：
 *   - legacy 明文阶段用 `1.0.1123012\0`（本常量）
 *   - Safety 握手用 `3.1.6030516\0`（`SAFETY_NATIVE_VERSION`）
 *
 * 参考 cozyting：
 *   `control.rs:31`  `NATIVE_VERSION_STRING = "1.0.1123012\0"`
 *   `control.rs:98`  `SAFETY_NATIVE_VERSION = "3.1.6030516"`
 *
 * 之前 `bootstrapLegacy` 里直接写了 `3.1.6030516\0`——那其实用的是 Safety
 * 版本的字符串去应答 legacy 的 `0x0036`。设备能容忍（因为紧接着就走
 * Safety 协商），但**只读查询只发 legacy 三帧**，设备不会往下走，
 * 版本不对就不回 `0x001f`——表现就是「发现阶段查不到名字」。
 */
const LEGACY_NATIVE_VERSION = '1.0.1123012\0';

/** Safety 握手用的版本（不带 NUL，由调用方拼）。 */
const SAFETY_NATIVE_VERSION = '3.1.6030516';

const CMD_OPEN = 0x0000;
const CMD_CLOSE = 0x0002;
const CMD_PAUSE = 0x0004;
const CMD_RESUME = 0x0006;
const CMD_SET_VOLUME = 0x000c;
const CMD_GET_VOLUME = 0x000e;
const CMD_GET_VOLUME_ACK = 0x000f;
const CMD_GET_DEVICE_INFO = 0x001e;
const CMD_GET_DEVICE_INFO_ACK = 0x001f;
const CMD_HEARTBEAT = 0x001a;
/** 设备主动推送的状态通知（音量、播放状态等）。 */
const CMD_NOTIFY = 0x0022;
const CMD_SET_POSITION = 0x0056;
const CMD_SET_MEDIA_INFO = 0x0012;
const CMD_SET_LOCAL_DEVICE_INFO = 0x0058;
const CMD_SET_PLAY_SOURCE = 0x0040;
const CMD_SET_MIRROR_KEY = 0x006c;
const CMD_NATIVE_VERSION = 0x0036;
const CMD_NATIVE_VERSION_ACK = 0x0037;
const CMD_LEGACY_CHALLENGE = 0x0028;
const CMD_LEGACY_CHALLENGE_ACK = 0x0029;

/* Safety 握手命令号 */
const CMD_SAFETY_INFO = 0x1400;
const CMD_SAFETY_INFO_ACK = 0x1401;
const CMD_SAFETY_AUTH = 0x1402;
const CMD_SAFETY_AUTH_ACK = 0x1403;
const SAFETY_ACK_RESULT_OK = '0';

/* ---------------- 源端身份 ---------------- */

export interface MiPlaySourceIdentity {
  /** 显示在音箱上的来源名，`/` 转义为 `\/`。 */
  sourceName: string;
  /** `single_room` / `multi_room` / `stereo`；初期固定 single_room。 */
  refFunction: string;
}

export const DEFAULT_IDENTITY: MiPlaySourceIdentity = {
  sourceName: 'Sakura Desktop',
  refFunction: 'single_room',
};

function escapeSourceName(name: string): string {
  return name.replace(/\\/g, '\\\\').replace(/\//g, '\\/');
}

/* ---------------- 逐帧日志过滤 ---------------- */

/**
 * 空载荷的确认帧。这些帧没有信息量，静默处理。
 *
 * 频率（实测）：
 *   - `0x0057` SET_POSITION_ACK   1 条/秒   （跟着 POSITION_INTERVAL_MS）
 *   - `0x001b` HEARTBEAT_ACK      1 条/5 秒 （跟着 HEARTBEAT_INTERVAL_MS）
 *   - `0x000d` SET_VOLUME_ACK     调音量时
 *   - `0x000f` GET_VOLUME_ACK     握手后一次（这个有载荷，见下）
 *
 * 注意 `0x000f` 有 5 字节载荷，会被「有载荷就打印」的规则放行，
 * 放进这个集合也不会漏——`shouldLogFrame` 先判载荷再看命令。
 */
const QUIET_ACK_COMMANDS = new Set<number>([
  0x000d, // SET_VOLUME_ACK
  0x0057, // SET_POSITION_ACK
  0x001b, // HEARTBEAT_ACK
  0x0059, // SET_LOCAL_DEVICE_INFO_ACK
  0x0013, // SET_MEDIA_INFO_ACK
  0x0041, // SET_PLAY_SOURCE_ACK
]);

/**
 * 握手阶段的命令。这些只在投送开始时出现一次，全打。
 *
 * 排查「连不上」时全靠这几行，不能省。
 */
function isHandshakeCommand(cmd: number): boolean {
  return (
    cmd === 0x0028 || // LEGACY_CHALLENGE
    cmd === 0x0029 || // LEGACY_CHALLENGE_ACK
    cmd === 0x0036 || // NATIVE_VERSION
    cmd === 0x0037 || // NATIVE_VERSION_ACK
    cmd >= 0x1400 // SAFETY_INFO / SAFETY_AUTH 系列
  );
}

/**
 * 这一帧值不值得打日志。
 *
 * 三类要打：
 *   1. **有载荷**——业务数据、错误原因、音量值都在这里
 *   2. **握手阶段**——排查连接问题时必须看
 *   3. **未知命令**——兼容不同 ROM 版本时要看设备发了什么新东西
 *
 * 其余（空载荷的 ACK）一律静默。
 *
 * @param payloadLen 解密**之后**的明文长度。加密帧的原始长度是密文长度，
 *                   不能用来判断。
 * @param secured    握手是否已完成。握手期间所有帧都打，方便排查。
 */
function shouldLogFrame(cmd: number, payloadLen: number, secured: boolean): boolean {
  if (!secured) return true; // 握手期间全打
  if (isHandshakeCommand(cmd)) return true;
  if (payloadLen > 0) return true; // 有载荷就值得看
  if (QUIET_ACK_COMMANDS.has(cmd)) return false; // 空载荷 ACK，静默
  return true; // 未知的空帧，留着看
}

/* ---------------- 设备引导状态 ---------------- */

/**
 * `GET_DEVICE_INFO(0x001e)` 应答里我们关心的字段。
 *
 * 全部来自 KV TLV（`decodeKv`），设备回什么就有什么，缺失的是 `undefined`。
 *
 * 字段来源：
 *   - cozyting `frame.rs` 的 `DeviceInfoMeta`：只取 `miName` / `roomName`
 *   - MiPlayForWindows `MiPlayFreshLegacyReceiverBootstrapPlan.cs`：完整 20 个字段
 *   - sound-share `protocol.rs:2115`：`model`（实测电视回 "Android TV"）
 *
 * 这里取其中对「显示成什么设备」有用的那些。
 */
export interface MiPlayDeviceInfo {
  /** 用户在米家里给设备起的名字，如「客厅电视」。最贴近用户认知。 */
  miName?: string;
  /** 米家房间名，如「客厅」。 */
  roomName?: string;
  /** 硬件型号，如 "Android TV"。不同 ROM 差异大。 */
  model?: string;
  /** 设备类型标识。 */
  deviceType?: string;
  /** 米家设备 ID（`miotDid`），全局唯一，可用于识别同一台设备。 */
  miotDid?: string;
  /** 序列号。 */
  serialNumber?: string;
  /** ROM 版本。排查兼容性问题时有用。 */
  romVersion?: string;
  /** 声道（center / left / right），多房间音频用。 */
  channel?: string;
  /** 分组名，多房间场景。 */
  groupName?: string;
  /** 原始 KV，未识别的字段也留着。 */
  raw: Record<string, string>;
}

export interface BootstrappedDevice {
  volume: number | undefined; // 0..100
  mirrorMode: number | undefined; // 0=mirror off, 2=audio only（小米妙播会把 mirror 打开）
  state: number | undefined; // 0=initial, 2=playback
  /** `GET_DEVICE_INFO` 读到的设备元数据。没读过是 undefined。 */
  info: MiPlayDeviceInfo | undefined;
}

/* ---------------- ControlSession ---------------- */

export interface ControlSessionOptions {
  /** 毫秒。默认 10 秒。 */
  connectTimeoutMs?: number;
  /** 毫秒，单条帧读超时。默认 10 秒。 */
  readTimeoutMs?: number;
}

export class ControlSession {
  private socket: net.Socket;
  private targetHost: string;
  private readBuffer: Buffer = Buffer.alloc(0);
  private seqCounter = 0;
  private closed = false;
  private deviceStatus: BootstrappedDevice = {
    volume: undefined,
    mirrorMode: undefined,
    state: undefined,
    info: undefined,
  };

  /**
   * 最后一次收到对端任何帧的时刻（`Date.now()`）。
   *
   * ## 为什么需要
   *
   * 设备「意外退出」有两种，只有一种会让 socket 报错：
   *
   *   1. **进程被杀 / 断电 / Wi-Fi 断** → TCP RST，我们这条 socket
   *      读的时候 `ECONNRESET`，能立刻发现。
   *
   *   2. **用户从电视上切走 App / 点退出** → 电视那边的播放器停了，
   *      但 **TCP 连接还在**，我们继续写音频也照样写成功。
   *      socket 一声不响，`failFromSocket` 永远不会被调用。
   *
   * 第 2 种就是「接收端退出之后它还是会往下放」的真正原因：
   * 主进程完全不知道设备已经不播了，一路推到这首结束，
   * 然后 `finished` 变 true → 切下一首 → 又推完 → 又切……
   *
   * 设备正常时会每秒回 `SET_POSITION_ACK(0x0057)`、
   * 每 5 秒回 `HEARTBEAT_ACK(0x001b)`。用这个时间戳判断
   * 「太久没收到任何东西」，就是最直接的存活检测。
   */
  private lastRecvAt = 0;

  /**
   * 最后收到对端帧的时刻，用来做存活检测。
   *
   * `0` 表示还没收到过任何帧（刚连上）。
   */
  get lastReceivedAt(): number {
    return this.lastRecvAt;
  }

  /** 本端最近一次发心跳的时刻，用于「发过之后才开始计时」。 */
  private lastHeartbeatSentAt = 0;

  get lastHeartbeatAt(): number {
    return this.lastHeartbeatSentAt;
  }

  /**
   * `setVolume` 的调用计数。
   *
   * 用来判断 `getVolume()` 等待 ACK 期间用户有没有改过音量——
   * 改过的话设备报的是旧值，不能覆盖。
   */
  private volumeWriteCount = 0;

  /**
   * 设备侧音量变化回调（`0x0022 NOTIFY` 的 `volume` 通知触发）。
   *
   * 由 `MiPlaySession` 挂上，用来把新音量**立刻**推给渲染进程，
   * 而不是等下一次 1.5 秒轮询。
   */
  onVolumeChanged?: (volume: number) => void;

  /* ---------- Safety 加密通道（握手后启用） ---------- */
  /** authKey 是从四端点派生的 32 hex chars ASCII buffer。 */
  private authKey: string | null = null;
  /** 出站 CBC 链（本端发往电视）。 */
  private tx: DirectionalCipher | null = null;
  /** 入站 CBC 链（电视发往本端）。 */
  private rx: DirectionalCipher | null = null;
  /** 双向 HMAC 互验完成后 true——之后所有业务帧都走 encrypt/seal。 */
  private secure = false;

  /** 我们自己的本地 IP / 端口（用于 authKey 派生）。 */
  private localIp!: string;
  private localPort!: number;

  static async connect(host: string, opts: ControlSessionOptions = {}): Promise<ControlSession> {
    const connectTimeout = opts.connectTimeoutMs ?? 10_000;
    const readTimeout = opts.readTimeoutMs ?? 10_000;

    console.log(`[miplay] 连接 ${host}:${CONTROL_PORT}...`);

    const socket = net.connect({ host, port: CONTROL_PORT });
    await new Promise<void>((resolve, reject) => {
      const onConnect = (): void => {
        cleanup();
        resolve();
      };
      const onError = (err: Error): void => {
        cleanup();
        reject(err);
      };
      const timer = setTimeout(() => {
        socket.destroy();
        cleanup();
        reject(new Error(`8899 connect timeout to ${host}`));
      }, connectTimeout);
      const cleanup = (): void => {
        socket.removeListener('connect', onConnect);
        socket.removeListener('error', onError);
        clearTimeout(timer);
      };
      socket.once('connect', onConnect);
      socket.once('error', onError);
    });

    socket.setTimeout(readTimeout);
    socket.setNoDelay(true);
    const sess = new ControlSession(host, socket);

    // 从 socket 读我们自己的本地 IP + 端口（新版 Node 里 localPort 是 getter 属性）
    const s = socket as unknown as {
      localAddress?: string | { address?: string } | (() => string | { address?: string } | undefined);
      localPort?: number;
    };
    const raw = typeof s.localAddress === 'function' ? s.localAddress() : s.localAddress;
    sess.localIp = typeof raw === 'string' ? raw : (raw?.address ?? host);
    sess.localPort = s.localPort ?? 0;

    console.log(`[miplay] 已连接 ${sess.localIp}:${sess.localPort} → ${host}:${CONTROL_PORT}`);

    // 监听 socket 事件（用于 debug 诊断，不是业务逻辑）
    socket.once('close', (hadError) => {
      console.log(`[miplay] socket close, hadError=${hadError}`);
    });
    socket.once('end', () => {
      console.log(`[miplay] socket end（对端发起 FIN）`);
    });
    socket.once('error', (err) => {
      console.log(`[miplay] socket error:`, err.message);
    });
    socket.once('timeout', () => {
      console.log(`[miplay] socket timeout（空闲超时）`);
    });

    return sess;
  }

  private constructor(host: string, socket: net.Socket) {
    this.targetHost = host;
    this.socket = socket;
    /*
     * 起常驻读取泵。
     *
     * **这是设备主动推送能到达的唯一途径。**
     *
     * 改造前 `nextFrame()` 是唯一读 socket 的地方，而它只在握手
     * （`bootstrapLegacy` / `waitFor`）和 `getVolume()` 期间被调用。
     * 投送开始后没有任何代码再调 `nextFrame()`，于是设备推来的
     * `0x0022 NOTIFY` 就一直躺在内核缓冲区里——设备音量真的变了，
     * 我们永远不知道。
     *
     * 现在改成：socket 的 `data` 事件常驻，收到就解析、就地处理 NOTIFY、
     * 其余帧进 `frameQueue` 等 `nextFrame()` 来取。
     */
    this.startReadPump();
  }

  /**
   * 常驻读取泵。
   *
   * 用 `data` 事件而不是 `readable` + `socket.read()`：
   * `data` 是流式回调，不需要谁主动去拉；`readable` 只是「有数据可读」
   * 的通知，还得有人调用 `read()` 才真正取出来——原来那个按需模型
   * 正是 NOTIFY 丢失的原因。
   *
   * 解析交给 `emitFrames()`，它按 9 字节头 + length 切帧，
   * 处理粘包/半包。
   */
  private startReadPump(): void {
    this.socket.on('data', (chunk: Buffer) => {
      if (this.closed) return;
      this.readBuffer = Buffer.concat([this.readBuffer, chunk]);
      this.emitFrames();
    });
    this.socket.on('end', () => {
      console.log('[miplay] 控制通道对端关闭');
    });
    this.socket.on('error', (err: Error) => {
      console.log(`[miplay] 控制通道错误: ${err.message}`);
    });
  }

  get status(): BootstrappedDevice {
    return this.deviceStatus;
  }

  /* localAddress / localPort 已在 connect() 里从 socket 读好，存到 this.localIp / this.localPort */

  /**
   * 远端地址字符串，用于错误信息。
   *
   * remoteAddress 在新版 Node 里也是 getter（老版是方法），跟 localAddress 一样的坑。
   * 而且 socket 刚 connect 完时 remoteAddress 可能还没初始化（undefined），
   * 这时回退到 `this.targetHost`（我们知道自己连的是谁）。
   */
  private getPeerLabel(): string {
    try {
      const s = this.socket as unknown as {
        remoteAddress?: string | { address?: string } | (() => string | { address?: string } | undefined);
        remotePort?: number;
      };
      const raw = typeof s.remoteAddress === 'function' ? s.remoteAddress() : s.remoteAddress;
      const addr = typeof raw === 'string' ? raw : (raw?.address ?? undefined);
      const port = s.remotePort;
      if (addr && port !== undefined) return `${addr}:${port}`;
      // socket 属性还没初始化（新版 Node），回退到我们知道的目标 host
      return this.targetHost;
    } catch {
      return this.targetHost || 'unknown';
    }
  }

  /* ---------- 读循环（统一手动模式） ---------- */

  private frameQueue: MiPlayFrame[] = [];

  /** 从 socket.readBuffer 里尽量解出完整帧，进 frameQueue。 */
  private emitFrames(): void {
    while (true) {
      if (this.readBuffer.length < 9) return;
      const len = this.readBuffer.readUInt32BE(5);
      /*
       * **长度必须有上界。**
       *
       * `frame.ts` 里定义了 `MAX_PAYLOAD`，但那个校验在 `decodeFrame`
       * 内部——而下面 476 行的长度判断**先于** `decodeFrame` 执行，
       * 所以这条路径永远走不到它。
       *
       * 触发是自激的：一次字节错位就能进 473 行的重同步（丢 1 字节），
       * 读指针落到非帧边界后，466 行从错位数据里读出的 `len` 很容易是
       * `0xFFFFFFFF` 量级；此后 `9 + len ≈ 4.29e9`，`readBuffer` 永远
       * 不够长 → **永久 return**，而 417 行继续 `Buffer.concat` 追加。
       *
       * 后果：控制通道彻底死掉（心跳/音量/进度全停），同时 `readBuffer`
       * 无界增长直到 OOM。不需要恶意对端，普通半包加一次错位就够。
       */
      if (len > MAX_PAYLOAD) {
        console.error(
          `[miplay] 帧长度异常（${len} > ${MAX_PAYLOAD}），丢弃缓冲重新同步`,
        );
        this.readBuffer = Buffer.alloc(0);
        return;
      }
      if (this.readBuffer.length < 9 + len) return;

      let frame: MiPlayFrame;
      try {
        frame = decodeFrame(this.readBuffer, 0).frame;
      } catch {
        this.readBuffer = this.readBuffer.subarray(1);
        continue;
      }
      this.readBuffer = this.readBuffer.subarray(9 + len);

      // 解密：rx 存在 + payload 以 SafetyData 前缀开头
      const cmdName = frame.command.toString(16).padStart(4, '0');
      const isEncrypted =
        frame.payload.length >= SAFETY_ENVELOPE_PREFIX.length &&
        frame.payload.subarray(0, 4).equals(SAFETY_ENVELOPE_PREFIX);

      if (this.rx !== null && isEncrypted) {
        try {
          frame = { ...frame, payload: this.rx.open(frame.payload) };
        } catch (err) {
          console.error(`[miplay]   → 解密失败 cmd=0x${cmdName} seq=${frame.sequence}:`, (err as Error).message);
          // 解密失败也把原始加密帧放 queue——让上层决定怎么处理
        }
      }

      /*
       * 逐帧日志按重要性过滤。
       *
       * 位置 ACK(0x0057) 每秒一条、心跳 ACK(0x001b) 每 5 秒一条，
       * 全是空载荷的确认帧——原来每帧打两行（收帧 + 解密），
       * 稳定 2.4 行/秒，把真正有用的日志（NOTIFY、握手、错误）全淹了。
       *
       * 现在只打三类：
       *   1. 有载荷的帧（可能是业务数据、错误原因）
       *   2. 握手阶段（cmd >= 0x1400 或 0x0028/0x0029/0x0036/0x0037）
       *   3. 未知命令（排查兼容性问题时要看）
       *
       * 空载荷的 ACK 一律静默。
       */
      if (shouldLogFrame(frame.command, frame.payload.length, this.secure)) {
        console.log(
          `[miplay] ← 帧 cmd=0x${cmdName} seq=${frame.sequence} ` +
            `payloadLen=${frame.payload.length} encrypted=${isEncrypted}`,
        );
        if (frame.payload.length > 0) {
          console.log(
            `[miplay]   → 明文前32B=${frame.payload.subarray(0, Math.min(32, frame.payload.length)).toString('hex')}`,
          );
        }
      }

      /*
       * NOTIFY(0x0022) 在**这里**就地处理，不进队列。
       *
       * 设备用 0x0022 主动推送状态变化，音量就是其中一种：
       *     `06 'volume' 07 00 00 00 37`  → volume = 55
       * （sound-share `protocol.rs` 的
       *  `volume_notification_matches_reference_receiver_wire_format` 断言）
       *
       * 以前这里直接 push 进队列，而 `nextFrame` 见到 0x0022 就 `continue`
       * 丢掉——等于所有通知都被扔了。表现就是「设备音量真的变了，
       * 但我们永远显示旧值」。
       *
       * 就地处理的好处：不管有没有人在 `nextFrame` 等着，通知都不会丢。
       */
      if (frame.command === CMD_NOTIFY) {
        // NOTIFY 也是「对端活着」的证据，虽然它不进队列。
        this.lastRecvAt = Date.now();
        this.handleNotify(frame.payload);
        continue;
      }

      /*
       * 记下「对端还活着」。
       *
       * 放在 `continue` 之后、入队之前：NOTIFY 也算存活证据，
       * 但它已经 `continue` 了，所以要在前面单独记一次。
       */
      this.lastRecvAt = Date.now();

      this.frameQueue.push(frame);
    }
  }

  /**
   * 处理设备主动推送的 NOTIFY。
   *
   * 目前认两类：
   *   - `volume`：音量变化（type `0x07` = u32be）
   *   - `state` / `first-audiopcm`：播放状态（type `0x03` = u8）
   *
   * 认不出的只记日志，不报错——通知是设备自主发的，种类会随 ROM 变化。
   */
  private handleNotify(payload: Buffer): void {
    const n = decodeNotify(payload);
    if (!n) {
      console.log(`[miplay] ← NOTIFY 无法解析: ${payload.toString('hex')}`);
      return;
    }
    if (n.value === undefined) {
      console.log(`[miplay] ← NOTIFY ${n.label}（无值）`);
      return;
    }
    if (n.label === 'volume') {
      const v = Math.min(n.value, VOLUME_CAP);
      this.deviceStatus = { ...this.deviceStatus, volume: v };
      console.log(`[miplay] ← NOTIFY 音量 = ${v}`);
      /*
       * 通知上层。上层据此**立即**推送一次 status 给渲染进程，
       * 不用等 1.5 秒轮询——设备上拧旋钮，客户端数字立刻跟着动。
       */
      this.onVolumeChanged?.(v);
      return;
    }
    if (n.label === 'state') {
      this.deviceStatus = { ...this.deviceStatus, state: n.value };
      console.log(`[miplay] ← NOTIFY 状态 = ${n.value}`);
      return;
    }
    console.log(`[miplay] ← NOTIFY ${n.label} = ${n.value}`);
  }

  /**
   * 读下一帧：只从 `frameQueue` 取，不再自己拉 socket。
   *
   * socket 由 `startReadPump()` 的 `data` 事件常驻喂进来，
   * 这里只负责「等到队列里有东西」。
   *
   * NOTIFY 在 `emitFrames()` 里就处理掉了，不会进队列，
   * 所以这里不用再跳过 `0x0022`。
   */
  private async nextFrame(timeoutMs = 10_000): Promise<MiPlayFrame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const f = this.frameQueue.shift();
      if (f) return f;
      // 队列空：等一小会儿再看。用 Promise 而不是忙轮询，别占满 CPU。
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(20, Math.max(1, deadline - Date.now())));
      });
    }
    throw new Error(`timeout waiting for frame from ${this.getPeerLabel()}`);
  }

  /**
   * 等 socket 可读，把 socket.read() 读到的数据追加到 readBuffer。
   *
   * @deprecated 已被 `startReadPump()` 的常驻 `data` 事件取代。
   * 保留只为兼容旧调用点；新代码不要再调。
   */
  /**
   * 等一个特定命令的帧。
   *
   * **不匹配的帧要放回队列头，不能丢。**
   *
   * 原来这里是 `if (f.command === command) return f;` 直接丢弃其余帧。
   * 单个查询时没事，但一旦有并发查询（比如同时读音量 + 读设备信息），
   * 两条 `waitFor` 会互相偷走对方的应答：A 等 0x001f 却先拿到 0x000f
   * 并丢掉，B 就永远等不到 → 双双超时。
   *
   * 放回队列头（`unshift`）让另一条 `waitFor` 还能取到它。
   * 代价是同一帧可能被反复取出又放回，但队列长度极小（个位数），
   * 而且每次循环都有一帧被消费或超时退出，不会死循环。
   */
  private async waitFor(command: number, timeoutMs = 10_000): Promise<MiPlayFrame> {
    const deadline = Date.now() + timeoutMs;
    const skipped: MiPlayFrame[] = [];
    try {
      while (Date.now() < deadline) {
        const f = await this.nextFrame(Math.max(50, deadline - Date.now()));
        if (f.command === command) return f;
        // 不是我们要的：先攒着，退出时按原顺序放回队列头
        skipped.push(f);
        // 攒太多说明对端在狂发我们不认识的东西，别把内存撑爆
        if (skipped.length > 64) break;
      }
    } finally {
      if (skipped.length > 0) this.frameQueue.unshift(...skipped);
    }
    throw new Error(`timeout waiting for 0x${command.toString(16)} from ${this.getPeerLabel()}`);
  }

  /* ---------- 写 ---------- */

  private writeFrame(frame: MiPlayFrame, secure = false): void {
    // secure 或（默认）全局 secure——用 tx.seal 加密 payload
    const useSecure = secure || this.secure;
    const payload = useSecure && this.tx ? this.tx.seal(frame.payload) : frame.payload;
    const buf = encodeFrame({ ...frame, payload });
    this.socket.write(buf);
  }

  private nextSeq(): number {
    /*
     * 序号是 16 位，必须取模。
     *
     * `frame.ts` 用 `buf.writeUInt16BE(frame.sequence, 3)` 写帧头，
     * 而它只接受 0..65535——超过就抛
     * `RangeError: The value of "value" is out of range`。
     *
     * 触发条件是单会话累计写帧数 > 65532：`setPosition` 每秒 1 帧 +
     * 心跳每 5 秒 1 帧 + 音量/元数据，约 15 小时连续投送。
     *
     * 后果：之后所有 `writeFrame` 抛错。进度上报和心跳有 catch 会静默
     * 吞掉（进度条和存活检测同时失效），而 `setVolume` / `sendMediaInfo`
     * / `pause` 会把异常直接抛给 IPC 调用方。
     *
     * 协议本身就是 16 位序号，回绕是正常行为。
     */
    this.seqCounter = (this.seqCounter + 1) & 0xffff;
    return this.seqCounter;
  }

  /* ---------- Legacy + Safety 完整 bootstrap ---------- */

  /**
   * 完整 8899 通道认证流程。
   *
   * 参考 miplay_cmd.py::ControlSession.handshake()，与设备的交互：
   *   1. 等设备发 0x0028 数字挑战
   *   2. 本端 0x0036 + 0x0029 + 0x1400 三个帧背靠背（明文）
   *   3. 本端从四元组派生 authKey → 建立 tx/rx 两条 DirectionalCipher
   *   4. 设备 0x1401（选择加密算法）→ 本端 0x1402（加密，给设备看我们的 nonce）
   *   5. 设备 0x1402（加密）→ 本端 0x1403（加密，回 HMAC result:"0"）
   *   6. 设备 0x1403（加密，回 HMAC）→ 双向 HMAC 互验完成，此后所有帧走 SafetyData 加密
   *   7. 进入业务帧：SET_LOCAL_DEVICE_INFO / GET_MIRROR_MODE / HEARTBEAT ...
   */
  async bootstrapLegacy(identity: MiPlaySourceIdentity): Promise<BootstrappedDevice> {
    // 1. 等设备发 LEGACY_CHALLENGE(0x0028)
    const challenge = await this.waitFor(CMD_LEGACY_CHALLENGE);

    /*
     * 挑战值只做**记录**，不因为它"看起来不标准"就中断。
     *
     * Python 参考实现是这么写的：
     *     valid = 12 <= len(challenge) <= 17 and all(48 <= b <= 57 for b in challenge)
     *     rep.frames.append("challenge ... valid=%s" % valid)
     *     # ← 没有 raise，继续往下走
     *
     * 响应算法是 `HMAC-SHA1(challenge_key(), challenge)`，直接拿原始字节算，
     * 长度和字符集都不影响结果。之前这里 throw，遇到 11 位的挑战值
     * （这台电视偶尔会发）就直接失败，而 Python 那边照常跑通。
     */
    const looksStandard = isValidLegacyChallenge(challenge.payload);
    console.log(
      `[miplay] 挑战值 ${challenge.payload.length} 字节` +
      `${looksStandard ? '' : '（非标准长度/字符集，继续）'}: ` +
      challenge.payload.toString('ascii'),
    );

    // 2. 三个帧**背靠背**发送（明文）——seq 分别是 1, challenge.seq, 2
    //
    // 这里用的是 **Safety 版本**（3.1.6030516\0），不是 legacy 版本。
    // 因为我们紧接着就发 0x1400 走 Safety 协商，设备按 Safety 路径处理。
    // 只读查询（fetchDeviceInfo）只发 legacy 三帧、不发 0x1400，
    // 那边必须用 legacy 版本——两处不能混。
    const versionPayload = Buffer.from(`${SAFETY_NATIVE_VERSION}\0`, 'ascii');
    const authChallengeResp = legacyChallengeResponse(challenge.payload);
    const safetyOffer = Buffer.from(SAFETY_INFO_OFFER, 'utf8');
    const safetyInfoPayload = opackWrap('cmd', safetyOffer);

    this.writeFrame({ command: CMD_NATIVE_VERSION, sequence: 1, payload: versionPayload });
    // 关键：0x0029 必须**回显 challenge 的 sequence**（参考项目实证）
    this.writeFrame({ command: CMD_LEGACY_CHALLENGE_ACK, sequence: challenge.sequence, payload: authChallengeResp });
    this.writeFrame({ command: CMD_SAFETY_INFO, sequence: 2, payload: safetyInfoPayload });

    // seq 计数器推进到 3（后续业务帧从 3 开始）
    this.seqCounter = 3;

    // 3. authKey 派生 + DirectionalCipher 建立
    this.authKey = deriveAuthKey(this.targetHost, CONTROL_PORT, this.localIp, this.localPort);
    this.tx = new DirectionalCipher(this.authKey);
    this.rx = new DirectionalCipher(this.authKey);

    // 4~6. Safety 双向 HMAC 握手
    const myAuthMsg = newAuthMsg();
    let authAlg = 4; // 默认 SHA-256（参考项目实测电视选中 authAlgorithmType=4）
    let sentOurAuthMsg = false;
    let answeredPeerAuthMsg = false;
    let verifiedPeerAuthMsg = false;

    // 等待期间也会收到设备版本横幅 0x0037（明文），忽略即可
    const deadline = Date.now() + 20_000;
    while (!answeredPeerAuthMsg || !verifiedPeerAuthMsg) {
      if (Date.now() > deadline) {
        throw new Error('Safety handshake timeout');
      }

      const f = await this.nextFrame(Math.max(200, deadline - Date.now()));

      // 设备版本横幅——记录但忽略
      if (f.command === CMD_NATIVE_VERSION_ACK) {
        continue;
      }

      // SAFETY_INFO_ACK——设备选择加密算法
      if (f.command === CMD_SAFETY_INFO_ACK) {
        try {
          const wrapped = opackUnwrap(f.payload);
          const json = wrapped.data.toString('utf8');
          const m = json.match(/"authAlgorithmType"\s*:\s*"(\d+)"/);
          if (m) authAlg = Number.parseInt(m[1], 10);
        } catch { /* 忽略解析失败 */ }

        // 立即发我们的 authMsg（加密！）
        if (!sentOurAuthMsg) {
          sentOurAuthMsg = true;
          const ourAuthMsgJson = Buffer.from(`{"authMsg":"${myAuthMsg}"}`, 'utf8');
          const payload = opackWrap('cmd', ourAuthMsgJson);
          // secure=true 强制加密（虽然全局 secure 还没置 true，但 tx 已建好）
          this.writeFrame({ command: CMD_SAFETY_AUTH, sequence: this.nextSeq(), payload }, true);
        }
        continue;
      }

      // SAFETY_AUTH——设备给我们它的 authMsg（加密）
      if (f.command === CMD_SAFETY_AUTH) {
        const wrapped = opackUnwrap(f.payload);
        const json = wrapped.data.toString('utf8');
        const m = json.match(/"authMsg"\s*:\s*"([a-f0-9]+)"/);
        if (!m) throw new Error(`设备 SAFETY_AUTH 里找不到 authMsg: ${json}`);
        const peerAuthMsg = m[1];

        // 我们的应答：HMAC(authKey, peerAuthMsg, authAlg) + result:"0"
        const hmac = hmacAuthBuf(this.authKey, Buffer.from(peerAuthMsg, 'ascii'), authAlg);
        const ackJson = Buffer.from(`{"result":"${SAFETY_ACK_RESULT_OK}","authMsgAck":"${hmac}"}`, 'utf8');
        const ackPayload = opackWrap('ack', ackJson);
        this.writeFrame({ command: CMD_SAFETY_AUTH_ACK, sequence: this.nextSeq(), payload: ackPayload }, true);
        answeredPeerAuthMsg = true;
        continue;
      }

      // SAFETY_AUTH_ACK——设备对我们 authMsg 的 HMAC 应答
      if (f.command === CMD_SAFETY_AUTH_ACK) {
        const wrapped = opackUnwrap(f.payload);
        const json = wrapped.data.toString('utf8');

        // 检查 result 必须是 "0"
        const resultMatch = json.match(/"result"\s*:\s*"([^"]+)"/);
        if (resultMatch && resultMatch[1] !== SAFETY_ACK_RESULT_OK) {
          throw new Error(`设备安全认证拒绝，result=${resultMatch[1]}`);
        }

        // 验证设备给的 authMsgAck 是否正确
        const ackHmacMatch = json.match(/"authMsgAck"\s*:\s*"([a-f0-9]+)"/);
        if (!ackHmacMatch) throw new Error(`设备 SAFETY_AUTH_ACK 没有 authMsgAck: ${json}`);
        const expected = hmacAuthBuf(this.authKey, Buffer.from(myAuthMsg, 'ascii'), authAlg);
        if (ackHmacMatch[1] !== expected) {
          throw new Error(`设备 authMsgAck 不匹配`);
        }
        verifiedPeerAuthMsg = true;
        continue;
      }
    }

    if (!answeredPeerAuthMsg || !verifiedPeerAuthMsg) {
      throw new Error('Safety 双向互验失败');
    }

    // 双向 HMAC 互验完成 → 启用安全通道
    this.secure = true;

    /*
     * 7. 握手后第一帧：告知 sourceName。
     *
     * 和 Python `handshake()` 的结尾严格一致——**只发这一帧**：
     *     if source_name: self.set_local_device_info(source_name, ...)
     *
     * 其余帧（set_play_source / set_mirror_key / open）由调用方按
     * Python 的 web_cast 顺序依次发出，seq 走连续计数器。
     *
     * 之前这里先发了 5 帧（sourceName、isSameAccount、3 个 GET_*），
     * preparePlayback 又发一遍，seq 8/9/10 直接撞号。
     * 电视按 seq 校验流程阶段，撞号后 SET_PLAY_SOURCE 的 ACK(0x0041)
     * 永远不回，OPEN 之后也不回连。
     */
    this.writeFrame(textFrame(CMD_SET_LOCAL_DEVICE_INFO, this.nextSeq(),
      JSON.stringify({ sourceName: escapeSourceName(identity.sourceName) })));

    return this.deviceStatus;
  }

  /* ---------- preparePlayback ---------- */

  /**
   * SET_PLAY_SOURCE —— 告诉电视内容来源。
   *
   * 与 Python `web_cast.py` 的握手后流程严格对齐，那里只有 4 帧：
   *
   *     handshake()        → 结尾发 set_local_device_info(sourceName)
   *     set_play_source()  → 本方法
   *     set_mirror_key()
   *     open_stream()
   *
   * **不发、也不等任何 ACK**。Python 用 `send_one` 发完就走，
   * 从不 `read` 这些回包；真机上 SET_PLAY_SOURCE 的 ACK(0x0041)
   * 也从来不回（日志已证实），等它就是白等。
   *
   * seq 走连续计数器（`nextSeq()`），和 Python 的 `self.seq += 1` 一致。
   */
  preparePlayback(identity: MiPlaySourceIdentity): void {
    this.writeFrame(textFrame(CMD_SET_PLAY_SOURCE, this.nextSeq(),
      JSON.stringify({
        ref_channel: 'controlcenter',
        ref_function: identity.refFunction || 'single_room',
        ref_content: 'music_miui',
      })));
    console.log('[miplay] >> SET_PLAY_SOURCE');
  }

  /* ---------- send_open ---------- */

  /**
   * 发 SET_MIRROR_KEY(0x006c)：把媒体通道要用的三个密钥交给电视。
   *
   * 这三个 key 由**发送端随机生成**，不是从数据库或四元组推导的。
   * 参考实现（CozyTing）在 Open 之前必须发这一帧，否则电视没有解密媒体的凭据，
   * 反向连接可能建得起来但不会真正播放。
   *
   * 注意：这是**媒体密钥**，和命令通道的 authKey 是两套体系，不要混。
   */
  setMirrorKey(
    mediaAuthKey: string,
    streamKey: string,
    streamIv: string,
    wlanIp: string,
  ): void {
    const body = JSON.stringify({
      wlan0ip: wlanIp,
      authKey: mediaAuthKey,
      streamKey,
      streamIV: streamIv,
    });
    this.writeFrame(textFrame(CMD_SET_MIRROR_KEY, this.nextSeq(), body));
  }

  /**
   * 发 OPEN，让电视反向连过来。
   *
   * 格式：`wfd://<local_ip>:<reverse_port>?mirrorMode=1\0`
   *
   * **末尾的 NUL 是协议的一部分，不能省**——cozyting 的
   * `open_wfd_url()` 就是这么拼的，去掉之后电视不回连。
   *
   * seq 用 `nextSeq()` 自增，和 Python `open_stream() → send_one()` 一致。
   *
   * 注意不要和 cozyting 混用：cozyting 的 seq 是**整套硬编码**
   * （prepare_playback 用 8..13、OPEN 用 14），而 Python 是连续自增。
   * 两套各自自洽。我们 `preparePlayback` 走的是自增，OPEN 也必须自增，
   * 否则 OPEN 跳号，电视按 seq 校验流程阶段时对不上。
   */
  sendOpen(localIp: string, reversePort: number): void {
    const url = `wfd://${localIp}:${reversePort}?mirrorMode=1\0`;
    const seq = this.nextSeq();
    this.writeFrame(textFrame(CMD_OPEN, seq, url));
    console.log(`[miplay] >> OPEN ${url.replace(/\0$/, '\\0')} (${url.length}B, seq=${seq})`);
  }

  /* ---------- 运行期命令 ---------- */

  /**
   * 读设备当前音量（0..100）。
   *
   * 发空帧 `GET_VOLUME(0x000e)`，设备回 `GET_VOLUME_ACK(0x000f)`，
   * 载荷是 **5 字节标量**：`tag(0x00) + u32be`。
   *
   * 三家参考实现完全一致：
   *   - cozyting `frame.rs:63-73` 的 `decode_volume_ack`：
   *     4 字节按 u32be，5 字节走 `decode_scalar5`（要求 `p[0]==0`）
   *   - MiPlayForWindows `MiPlayLegacyStatusScalarCodec.cs:6-33`：
   *     "zero tag followed by an unsigned 32-bit big-endian value"
   *   - sound-share `protocol.rs:3363-3366` 的断言：
   *     `encode_get_volume_ack(54) == [0,0,0,0,54]`
   *
   * 注意 `SET_VOLUME(0x000c)` 的载荷是**裸 4 字节 u32be**，
   * 和 ACK 的 5 字节标量不是一回事，不要混。
   *
   * 读失败返回 `undefined`，不抛异常——音量只是辅助信息，
   * 拿不到不该让整个投送失败。
   */
  async getVolume(timeoutMs = 3000): Promise<number | undefined> {
    /*
     * 记下发起时的写序号。
     *
     * `GET_VOLUME` 要等一个 ACK（最长 3 秒），这期间用户可能已经拖了滑杆
     * 触发 `setVolume`。ACK 回来时如果发现 `setVolume` 之后又发生过写，
     * 说明设备报的是**改之前**的旧值，丢弃它——
     * 否则表现就是「拖到 60，过几秒又跳回去」。
     */
    const startedAtWrite = this.volumeWriteCount;
    try {
      this.writeFrame({
        command: CMD_GET_VOLUME,
        sequence: this.nextSeq(),
        payload: Buffer.alloc(0),
      });
      const f = await this.waitFor(CMD_GET_VOLUME_ACK, timeoutMs);
      const v = decodeVolumeAck(f.payload);
      if (v === undefined) {
        console.warn(
          `[miplay] GET_VOLUME_ACK 载荷无法解析（${f.payload.length} 字节）: ` +
            f.payload.toString('hex'),
        );
        return undefined;
      }
      if (this.volumeWriteCount !== startedAtWrite) {
        console.log('[miplay] 读音量期间用户已改过音量，丢弃这次的旧值');
        return this.deviceStatus.volume;
      }
      const clamped = Math.min(v, VOLUME_CAP);
      this.deviceStatus = { ...this.deviceStatus, volume: clamped };
      return clamped;
    } catch (err) {
      console.warn(`[miplay] 读音量失败: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /**
   * 读设备元数据（设备名、型号、房间等）。
   *
   * 发空帧 `GET_DEVICE_INFO(0x001e)`，设备回 `GET_DEVICE_INFO_ACK(0x001f)`，
   * 载荷是 **KV TLV**：`{ keyLen:u8 | key | type:u8 | value }*`。
   *
   * 字段清单来自三家参考实现：
   *   - cozyting `frame.rs` `DeviceInfoMeta`：`miName` / `roomName`
   *   - MiPlayForWindows `MiPlayFreshLegacyReceiverBootstrapPlan.cs`：20 个字段
   *   - sound-share `protocol.rs:2115`：`model`（实测电视回 "Android TV"）
   *
   * **这不是投送必需的一步**：cozyting 在 `bootstrap_safety` 之后发它
   * （`control.rs:431`），`prepare_playback` 里还会再发一次（`control.rs:456`）。
   * MiPlayForWindows 把它放在「source-name / canAlonePlayCtrl / alonePlayCapacity」
   * 那一批明文前缀之后。Python 参考实现定义了命令号但**从不发送**——
   * 也就是说投送能成，只是不知道对面是谁。
   *
   * 读失败返回 `undefined`，不抛异常。设备名只是展示信息。
   */
  async getDeviceInfo(timeoutMs = 3000): Promise<MiPlayDeviceInfo | undefined> {
    try {
      this.writeFrame({
        command: CMD_GET_DEVICE_INFO,
        sequence: this.nextSeq(),
        payload: Buffer.alloc(0),
      });
      const f = await this.waitFor(CMD_GET_DEVICE_INFO_ACK, timeoutMs);
      const raw = decodeKv(f.payload);
      if (Object.keys(raw).length === 0) {
        console.warn(
          `[miplay] GET_DEVICE_INFO_ACK 解析不出任何字段（${f.payload.length} 字节）: ` +
            f.payload.toString('hex'),
        );
        return undefined;
      }
      const pick = (k: string): string | undefined => {
        const v = raw[k]?.trim();
        return v ? v : undefined;
      };
      const info: MiPlayDeviceInfo = {
        miName: pick('miName'),
        roomName: pick('roomName'),
        model: pick('model'),
        deviceType: pick('deviceType'),
        miotDid: pick('miotDid'),
        serialNumber: pick('serialNumber') ?? pick('sn'),
        romVersion: pick('romVersion'),
        channel: pick('channel'),
        groupName: pick('groupName'),
        raw,
      };
      this.deviceStatus = { ...this.deviceStatus, info };
      console.log(
        `[miplay] 设备信息: ${info.miName ?? '(无名)'}` +
          (info.roomName ? ` @ ${info.roomName}` : '') +
          (info.model ? ` · ${info.model}` : '') +
          ` · ${Object.keys(raw).length} 个字段`,
      );
      return info;
    } catch (err) {
      console.warn(`[miplay] 读设备信息失败: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  setVolume(level: number): void {
    const clamped = Math.max(0, Math.min(VOLUME_CAP, Math.round(level)));
    this.writeFrame({
      command: CMD_SET_VOLUME,
      sequence: this.nextSeq(),
      payload: encodeVolume(clamped),
    });
    /*
     * 立刻写回 `deviceStatus.volume`。
     *
     * 不写的话 UI 会「调完几秒又变回 -」：`status` 每次都从
     * `deviceStatus.volume` 读，而它只在 `getVolume()` 里被赋过值——
     * 那次读取在握手时只跑一次，之后一直是 `undefined`。
     *
     * 设备不会主动回报音量变化（`SET_VOLUME` 的 ACK `0x000d`
     * 参考实现里也不等），所以本地记下来是唯一可靠的来源。
     */
    this.volumeWriteCount++;
    this.deviceStatus = { ...this.deviceStatus, volume: clamped };
  }

  /**
   * 心跳。载荷是 `u64 BE + 8 字节零`，不是空帧。
   *
   * 参考实现：`send_one(HEARTBEAT, struct.pack(">Q", value) + b"\x00" * 8)`
   * 空帧也能让链路保活，但格式对上更稳。
   */
  heartbeat(value = 0): void {
    const p = Buffer.alloc(16);
    p.writeBigUInt64BE(BigInt(value), 0);
    /*
     * 记下「我刚问过」。
     *
     * 存活检测要区分「刚连上还没到心跳周期」和「问了但没回」——
     * 只看 `lastRecvAt` 的话，前者会被误判成失联。
     */
    this.lastHeartbeatSentAt = Date.now();
    this.writeFrame({ command: CMD_HEARTBEAT, sequence: this.nextSeq(), payload: p });
  }

  /**
   * 上报播放进度（毫秒）。电视据此更新进度条。
   *
   * 参考实现：`send_one(SET_POSITION, struct.pack(">Q", position_ms))`
   * 载荷是 8 字节大端 u64，没有别的字段。
   *
   * 不发这个命令，电视上就只显示歌名歌手而没有进度条。
   */
  setPosition(positionMs: number): void {
    const p = Buffer.alloc(8);
    p.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(positionMs))), 0);
    this.writeFrame({ command: CMD_SET_POSITION, sequence: this.nextSeq(), payload: p });
  }

  pause(): void {
    this.writeFrame(emptyFrame(CMD_PAUSE, this.nextSeq()));
  }

  resume(): void {
    this.writeFrame(emptyFrame(CMD_RESUME, this.nextSeq()));
  }

  close(): void {
    this.writeFrame(emptyFrame(CMD_CLOSE, this.nextSeq()));
  }

  /**
   * 推歌曲元数据。
   *
   * 字段顺序与抓包一致（14 个 key）：
   *   mArtist mAlbum mTitle mDuration id mCoverUrl status volume mExtension
   *   mArt mLrc mPackageName mSourceName mDeviceState
   *
   * mDuration 是毫秒；传 int32 上限会让进度条溢出。
   * mPackageName 决定电视上显示哪个来源应用，缺了会显示成未知。
   * mLrc 是 base64(UTF-8 LRC)，没有歌词就不发这个 key（发空串会让电视
   * 预留歌词区却不填）。
   */
  sendMediaInfo(
    title: string,
    artist: string,
    sourceName: string,
    volume: number,
    opts: {
      album?: string;
      durationMs?: number;
      coverBase64?: string;
      lyricsBase64?: string;
      packageName?: string;
      deviceState?: number;
      extension?: number;
      status?: number;
    } = {},
  ): void {
    const json = JSON.stringify({
      mArtist: artist,
      mAlbum: opts.album ?? '',
      mTitle: title,
      mDuration: Math.max(0, Math.min(opts.durationMs ?? 0, 0x7fffffff)),
      id: '',
      mCoverUrl: '',
      status: opts.status ?? 0,
      volume,
      mExtension: opts.extension ?? 3,
      mArt: opts.coverBase64 ?? '',
      ...(opts.lyricsBase64 ? { mLrc: opts.lyricsBase64 } : {}),
      mPackageName: opts.packageName ?? 'com.miui.player',
      mSourceName: sourceName,
      mDeviceState: opts.deviceState ?? 3,
    });
    this.writeFrame(textFrame(CMD_SET_MEDIA_INFO, this.nextSeq(), json));
  }

  /* ---------- 关闭 ---------- */

  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.destroy(); } catch { /* 已关 */ }
  }

  /* ---------- 只读查询（发现阶段用） ---------- */

  /**
   * 极简只读查询设备的 `miName` / `roomName`。
   *
   * **这是发现阶段就能拿到设备真名的关键。**
   *
   * 为什么需要它：端口扫描发现的设备没有 mDNS TXT，名字只能是 IP；
   * 而 `GET_DEVICE_INFO(0x001e)` 在 **legacy 明文阶段就能查**，
   * 不需要走完 Safety 握手，也不需要投送。
   *
   * 流程（对齐 cozyting `control.rs:653-677` 的 `fetch_device_info_meta_legacy`）：
   *   1. 连接 8899
   *   2. 读 `0x0028` 挑战
   *   3. 发 `0x0036`(seq 0) + `0x0029`(挑战 seq) + `0x001e`(seq 1) 三帧背靠背
   *   4. 等 `0x001f`(seq 1) → decodeKv
   *   5. **直接 destroy，不发 CLOSE**
   *
   * 约束（cozyting 注释里明确写了）：
   *   「全程绝不发送 OPEN / CLOSE / SET_*，结束后仅 tcp_shutdown_only()」
   *
   * 不干扰正在投送的会话：这是一个**独立连接**，查完就断。
   * 但设备同一时间只接受一个控制连接，所以**投送中的设备不要查**
   * （调用方负责判断，见 manager.discover 里的 `activeIds`）。
   *
   * @returns 查到就返回，超时/拒连/协议错误返回 `undefined`（不抛）。
   */
  static async fetchDeviceInfo(
    host: string,
    timeoutMs = 1200,
  ): Promise<MiPlayDeviceInfo | undefined> {
    let ctl: ControlSession | null = null;
    try {
      ctl = await ControlSession.connect(host, {
        connectTimeoutMs: timeoutMs,
        readTimeoutMs: timeoutMs,
      });
      /*
       * 1. 等挑战。
       *
       * 必须显式传超时——`waitFor` 默认 10 秒，而这里总预算只有 1200ms。
       * 不传的话一条连不上的设备能把整轮扫描拖到 10 秒。
       */
      const challenge = await ctl.waitFor(CMD_LEGACY_CHALLENGE, timeoutMs);
      // 2. 三帧背靠背：版本 + 挑战应答 + 查设备信息
      ctl.writeFrame({
        command: CMD_NATIVE_VERSION,
        sequence: 0,
        payload: Buffer.from(LEGACY_NATIVE_VERSION, 'ascii'),
      });
      ctl.writeFrame({
        command: CMD_LEGACY_CHALLENGE_ACK,
        sequence: challenge.sequence,
        payload: legacyChallengeResponse(challenge.payload),
      });
      ctl.writeFrame({
        command: CMD_GET_DEVICE_INFO,
        sequence: 1,
        payload: Buffer.alloc(0),
      });
      /*
       * 3. 等应答。
       *
       * 和 cozyting `control.rs:665-673` 对齐：最多读 8 帧，
       * 只放过 `0x0037`(NATIVE_VERSION_ACK) 和心跳，其余一律视为异常。
       * 原来这里对任何非 0x001f 的帧都「继续等」，设备一旦先回别的
       * 业务帧就会白等到超时——现在明确跳过白名单，其余直接放弃。
       */
      const deadline = Date.now() + timeoutMs;
      for (let i = 0; i < 8 && Date.now() < deadline; i++) {
        let f: MiPlayFrame;
        try {
          f = await ctl.nextFrame(Math.max(50, deadline - Date.now()));
        } catch {
          break;
        }
        if (f.command === CMD_GET_DEVICE_INFO_ACK) {
          const raw = decodeKv(f.payload);
          if (Object.keys(raw).length === 0) {
            console.log(
              `[miplay] ${host} 0x001f 解析不出字段（${f.payload.length}B）: ` +
                f.payload.toString('hex'),
            );
            return undefined;
          }
          const pick = (k: string): string | undefined => {
            const v = raw[k]?.trim();
            return v ? v : undefined;
          };
          const info: MiPlayDeviceInfo = {
            miName: pick('miName'),
            roomName: pick('roomName'),
            model: pick('model'),
            deviceType: pick('deviceType'),
            miotDid: pick('miotDid'),
            serialNumber: pick('serialNumber') ?? pick('sn'),
            romVersion: pick('romVersion'),
            channel: pick('channel'),
            groupName: pick('groupName'),
            raw,
          };
          console.log(
            `[miplay] ${host} 设备信息: ${info.miName ?? '(无名)'}` +
              (info.roomName ? ` @ ${info.roomName}` : '') +
              ` · ${Object.keys(raw).length} 字段`,
          );
          return info;
        }
        if (f.command === CMD_NATIVE_VERSION_ACK || f.command === CMD_HEARTBEAT) {
          continue; // 白名单：版本横幅、心跳
        }
        console.log(
          `[miplay] ${host} 等 0x001f 时收到意外帧 0x${f.command.toString(16)}/${f.sequence}，放弃`,
        );
        return undefined;
      }
      console.log(`[miplay] ${host} 等 0x001f 超时`);
      return undefined;
    } catch (err) {
      console.log(
        `[miplay] ${host} 只读查询失败: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    } finally {
      // 只断开，不发 CLOSE——CLOSE 会改变设备状态
      ctl?.destroy();
    }
  }
}
