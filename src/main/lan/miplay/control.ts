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
  type MiPlayFrame,
} from './frame.js';

/* ---------------- 命令号 ---------------- */

const CMD_OPEN = 0x0000;
const CMD_CLOSE = 0x0002;
const CMD_PAUSE = 0x0004;
const CMD_RESUME = 0x0006;
const CMD_SET_VOLUME = 0x000c;
const CMD_HEARTBEAT = 0x001a;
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

/* ---------------- 设备引导状态 ---------------- */

export interface BootstrappedDevice {
  volume: number | undefined; // 0..100
  mirrorMode: number | undefined; // 0=mirror off, 2=audio only（小米妙播会把 mirror 打开）
  state: number | undefined; // 0=initial, 2=playback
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
  private deviceStatus: BootstrappedDevice = { volume: undefined, mirrorMode: undefined, state: undefined };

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
      console.log(`[miplay] ← 帧 cmd=0x${cmdName} seq=${frame.sequence} payloadLen=${frame.payload.length} encrypted=${isEncrypted}`);

      if (this.rx !== null && isEncrypted) {
        try {
          frame = { ...frame, payload: this.rx.open(frame.payload) };
          console.log(`[miplay]   → 解密成功，明文Len=${frame.payload.length}，前32B=${frame.payload.subarray(0, Math.min(32, frame.payload.length)).toString('hex')}`);
        } catch (err) {
          console.error(`[miplay]   → 解密失败:`, (err as Error).message);
          // 解密失败也把原始加密帧放 queue——让上层决定怎么处理
        }
      }

      this.frameQueue.push(frame);
    }
  }

  /** 读下一帧：先看队列，空则等 socket readable。跳过 NOTIFY(0x0022)。 */
  private async nextFrame(timeoutMs = 10_000): Promise<MiPlayFrame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // 先尝试从队列取
      while (this.frameQueue.length > 0) {
        const f = this.frameQueue.shift()!;
        if (f.command === 0x0022) continue; // NOTIFY 跳过
        return f;
      }
      // 从 socket 拉数据（readable 事件触发）
      await this.readSocketOnce();
      this.emitFrames();
    }
    throw new Error(`timeout waiting for frame from ${this.getPeerLabel()}`);
  }

  /**
   * 等 socket 可读，把 socket.read() 读到的数据追加到 readBuffer。
   *
   * 注意：每次读都加了 readable/end 监听器，必须在 settled 时**主动移除**——
   * 否则 timer 先触发 resolve 时，'once' 监听器会一直挂到 socket close。
   * 多轮 waitFor → nextFrame → readSocketOnce 累积下来就超 MaxListeners=10。
   */
  private async readSocketOnce(): Promise<void> {
    const chunk = this.socket.read();
    if (chunk) {
      this.readBuffer = Buffer.concat([this.readBuffer, chunk as Buffer]);
      console.log(`[miplay] read ${chunk.length} bytes: ${chunk.subarray(0, Math.min(32, chunk.length)).toString('hex')}${chunk.length > 32 ? '...' : ''}`);
      return;
    }

    let settled = false;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.socket.removeListener('readable', onReadable);
        this.socket.removeListener('end', onEnd);
        console.log(`[miplay] readSocketOnce 超时（200ms），当前 buffer=${this.readBuffer.length}B`);
        resolve();
      }, 200);
      const onReadable = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket.removeListener('end', onEnd);
        let c = this.socket.read();
        while (c) {
          this.readBuffer = Buffer.concat([this.readBuffer, c as Buffer]);
          console.log(`[miplay] read ${(c as Buffer).length} bytes: ${(c as Buffer).subarray(0, Math.min(32, (c as Buffer).length)).toString('hex')}${(c as Buffer).length > 32 ? '...' : ''}`);
          c = this.socket.read();
        }
        resolve();
      };
      const onEnd = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket.removeListener('readable', onReadable);
        reject(new Error('8899 socket closed by peer'));
      };
      this.socket.once('readable', onReadable);
      this.socket.once('end', onEnd);
    });
  }

  private async waitFor(command: number, timeoutMs = 10_000): Promise<MiPlayFrame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const f = await this.nextFrame(Math.max(50, deadline - Date.now()));
      if (f.command === command) return f;
      // 其他命令？看看是不是我们要的不同命令
      // NOTIFY 已经在 nextFrame 里跳过了，这里可能是其他非 NOTIFY 但非期望的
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
    return ++this.seqCounter;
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
    const versionPayload = Buffer.from('3.1.6030516\0', 'ascii');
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

  setVolume(level: number): void {
    this.writeFrame({
      command: CMD_SET_VOLUME,
      sequence: this.nextSeq(),
      payload: encodeVolume(level),
    });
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
}
