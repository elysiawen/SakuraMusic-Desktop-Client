import tls from 'node:tls';

/**
 * CASTV2 通道。
 *
 * Google Cast 的所有控制都走一条 TLS 长连接（默认 8009），
 * 上面跑的是「长度前缀 + protobuf 信封」的帧：
 *
 * ```
 * 4 字节大端长度 | CastMessage(protobuf)
 * ```
 *
 * `CastMessage` 只用到四个字段，其中 payload 是一段 JSON 字符串。
 * 手写这几个字段的 protobuf 编码比引 `protobufjs` + `.proto` 编译
 * 更轻，也不用在打包时带上二进制描述符——字段号固定，不会变。
 *
 * 字段号（cast_channel.proto）：
 * - 1 protocol_version（enum，CASTV2_1_0 = 0）
 * - 2 source_id（string）
 * - 3 destination_id（string）
 * - 4 namespace（string）
 * - 5 payload_type（enum，STRING = 0 / BINARY = 1）
 * - 6 payload_utf8（string）
 */

/** 与设备约定的协议版本；CASTV2_1_0 的值是 0。 */
const PROTOCOL_VERSION = 0;
/** payload_type: STRING = 0。 */
const PAYLOAD_STRING = 0;

/** 媒体命名空间：LOAD / PLAY / PAUSE / SEEK / GET_STATUS 都在这里。 */
export const NS_MEDIA = 'urn:x-cast:com.google.cast.media';
/** 连接命名空间：CONNECT / 心跳。 */
export const NS_CONNECTION = 'urn:x-cast:com.google.cast.tp.connection';
/** 接收器命名空间：LAUNCH / GET_STATUS。 */
export const NS_RECEIVER = 'urn:x-cast:com.google.cast.receiver';
/** 心跳命名空间。 */
export const NS_HEARTBEAT = 'urn:x-cast:com.google.cast.tp.heartbeat';

/* ---------------- protobuf 最小实现 ---------------- */

/** 写 varint（protobuf 的变长整数）。 */
function writeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

/** 写一个 length-delimited 字段（wire type 2）。 */
function writeBytesField(fieldNumber: number, value: Buffer): Buffer {
  return Buffer.concat([writeVarint((fieldNumber << 3) | 2), writeVarint(value.length), value]);
}

/** 写一个 varint 字段（wire type 0）。 */
function writeVarintField(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([writeVarint(fieldNumber << 3), writeVarint(value)]);
}

export interface CastFrame {
  sourceId: string;
  destinationId: string;
  namespace: string;
  /** JSON 字符串载荷。 */
  payload: string;
}

/** 把一个 CastMessage 编成完整帧（含 4 字节长度前缀）。 */
export function encodeCastFrame(frame: CastFrame): Buffer {
  const body = Buffer.concat([
    writeVarintField(1, PROTOCOL_VERSION),
    writeBytesField(2, Buffer.from(frame.sourceId, 'utf8')),
    writeBytesField(3, Buffer.from(frame.destinationId, 'utf8')),
    writeBytesField(4, Buffer.from(frame.namespace, 'utf8')),
    writeVarintField(5, PAYLOAD_STRING),
    writeBytesField(6, Buffer.from(frame.payload, 'utf8')),
  ]);

  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** 从 protobuf body 里读字段。只关心上面那六个。 */
function decodeCastMessage(body: Buffer): CastFrame | null {
  let offset = 0;
  let sourceId = '';
  let destinationId = '';
  let namespace = '';
  let payload = '';

  const readVarint = (): number => {
    let result = 0;
    let shift = 0;
    while (offset < body.length) {
      const byte = body[offset];
      offset += 1;
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7;
    }
    return result >>> 0;
  };

  while (offset < body.length) {
    const tag = readVarint();
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x7;

    if (wireType === 0) {
      readVarint();
      continue;
    }

    if (wireType === 2) {
      const length = readVarint();
      if (offset + length > body.length) return null;
      const value = body.subarray(offset, offset + length);
      offset += length;

      if (fieldNumber === 2) sourceId = value.toString('utf8');
      else if (fieldNumber === 3) destinationId = value.toString('utf8');
      else if (fieldNumber === 4) namespace = value.toString('utf8');
      else if (fieldNumber === 6) payload = value.toString('utf8');
      continue;
    }

    // 其它 wire type（fixed32/fixed64）在 CastMessage 里不会出现，遇到就放弃这一帧。
    return null;
  }

  return { sourceId, destinationId, namespace, payload };
}

/**
 * 从字节流里切帧。
 *
 * TCP 不保证一次 data 事件正好是一帧，所以要自己攒缓冲区。
 * 返回切出来的完整帧和剩余字节。
 */
export function decodeCastBuffer(buffer: Buffer): { frames: CastFrame[]; rest: Buffer } {
  const frames: CastFrame[] = [];
  let offset = 0;

  while (offset + 4 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    // 长度异常（>1MB）说明流已经错位，丢掉整个缓冲区重新同步。
    if (length === 0 || length > 1024 * 1024) return { frames, rest: Buffer.alloc(0) };
    if (offset + 4 + length > buffer.length) break;

    const body = buffer.subarray(offset + 4, offset + 4 + length);
    const frame = decodeCastMessage(body);
    if (frame) frames.push(frame);
    offset += 4 + length;
  }

  return { frames, rest: buffer.subarray(offset) };
}

/* ---------------- 连接 ---------------- */

/** 一条到 Cast 设备的连接。 */
export interface CastMessage {
  namespace: string;
  /** 原始 JSON 字符串。 */
  payload: string;
  sourceId: string;
  destinationId: string;
}

export type CastListener = (message: CastMessage) => void;

/**
 * Cast 连接。
 *
 * 设备用自签证书，而且证书里的 CN 往往是个随机 id，跟 IP 对不上，
 * 所以这里**不校验证书**——这是 Cast 协议的既定行为，官方客户端也这么做。
 * 连接只发生在局域网内，且我们只发控制指令、不传敏感数据。
 */
export class CastConnection {
  private socket: tls.TLSSocket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private listeners = new Set<CastListener>();
  private heartbeat: NodeJS.Timeout | null = null;
  private closed = false;

  /**
   * 连接断开回调（对端退出、socket 错误、心跳失败）。
   *
   * 由 session 挂上，用来把「设备断了」反映到会话状态。
   *
   * 没有这个回调时，`error` / `close` 只是静默清掉 `this.socket`，
   * 上层完全不知道——用户看到的就是「投过去没反应」。
   */
  onDisconnect: ((reason: string) => void) | null = null;

  /** 本端 id，随便取一个稳定的字符串。 */
  readonly sourceId = 'sender-0';
  /** 目标接收器 id，固定 `receiver-0`。 */
  readonly receiverId = 'receiver-0';
  /** 当前传输会话 id，LOAD 之后才知道。 */
  transportId = '';

  constructor(
    readonly host: string,
    readonly port = 8009,
  ) {}

  /** 建立连接并完成 CONNECT 握手。 */
  connect(timeoutMs = 8000): Promise<void> {
    return new Promise((resolve, reject) => {
      /*
       * 一次连接里 `error` 和 `close` 常常接连触发（RST 之后必然 close）。
       * 只让第一条上报，避免上层收到两遍「设备已断开」。
       */
      let reported = false;
      const report = (reason: string): void => {
        if (reported || this.closed) return;
        reported = true;
        this.onDisconnect?.(reason);
      };

      /**
       * 是否**成功连上过**。
       *
       * 区分两种失败：
       *
       *   - **没连上**（端口没开、握手超时）：只 `reject`，不报 disconnect。
       *     那次 `cast()` 调用会自己失败并弹错误，再报一次「设备已断开」
       *     是假消息——它从来没连上过，用户会看到两条提示。
       *
       *   - **连上后断了**（ECONNRESET / 对端 close）：必须报，否则上层
       *     永远停在「已连接」。
       *
       * 之前 `close` 分支无条件 `report`，而 Node 在 `error` 之后必然
       * 再发一次 `close`——于是连接失败也会推一条「设备已断开连接」。
       */
      let connected = false;

      const socket = tls.connect(
        {
          host: this.host,
          port: this.port,
          // 设备证书是自签的，且 CN 与 IP 不一致，只能跳过校验。
          rejectUnauthorized: false,
          timeout: timeoutMs,
        },
        () => {
          socket.setTimeout(0);
          this.socket = socket;
          connected = true;
          // 连上先连接收器：后续 LAUNCH / GET_STATUS 都靠它。
          this.send(NS_CONNECTION, this.receiverId, { type: 'CONNECT' });
          this.startHeartbeat();
          resolve();
        },
      );

      socket.on('data', (chunk) => this.onData(chunk));
      socket.on('error', (error) => {
        /*
         * 连接建立**之后**的错误（ECONNRESET / EPIPE）不能只靠 reject：
         * promise 早就 resolve 了，reject 是空操作，错误就此消失。
         *
         * 这类错误在设备意外退出时天天发生，必须上报给上层。
         *
         * 连接**还没**建立时只 reject，不报 disconnect——
         * 那次 `cast()` 调用会自己失败并弹错误，再报一次是重复提示。
         */
        if (this.closed) return;
        if (!this.socket) {
          reject(error);
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        report(
          code === 'ECONNRESET' || code === 'EPIPE'
            ? '设备已断开连接'
            : `设备连接中断（${code ?? error.message}）`,
        );
      });
      socket.on('timeout', () => {
        socket.destroy();
        reject(new Error('连接 Cast 设备超时'));
      });
      socket.on('close', () => {
        this.stopHeartbeat();
        this.socket = null;
        /*
         * 对端主动关闭（设备退出 App、关机）走的是 close 而不是 error。
         * 这里也要上报，否则上层永远停在「已连接」。
         *
         * **只在真的连上过之后才报。**
         * 连接失败时 Node 也会发 close，无条件上报会让用户在一次失败的
         * 投放里同时看到「连接失败」和「设备已断开连接」两条提示，
         * 而后者是假的——从来没连上。
         */
        if (connected) report('设备已断开连接');
      });
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const { frames, rest } = decodeCastBuffer(this.buffer);
    this.buffer = rest;

    for (const frame of frames) {
      // 心跳回包不用往上抛。
      if (frame.namespace === NS_HEARTBEAT) {
        if (frame.payload.includes('PING')) {
          /*
           * **PONG 要发回发来 PING 的那个虚拟连接**，不是固定发给 `receiver-0`。
           *
           * CASTV2 的心跳是按虚拟连接（`transport-xxx`）独立维护的。
           * 从 transport 发来的 PING 如果只回给 receiver-0，那条 transport
           * 连接就永远收不到回应，设备会判定它死亡并丢弃后续媒体指令——
           * 表现是「播着播着控制失效」。
           */
          const target = frame.sourceId || this.receiverId;
          try {
            this.send(NS_HEARTBEAT, target, { type: 'PONG' });
          } catch {
            // 连接已经断了，close 事件会处理。
          }
        }
        continue;
      }
      for (const listener of this.listeners) {
        listener({
          namespace: frame.namespace,
          payload: frame.payload,
          sourceId: frame.sourceId,
          destinationId: frame.destinationId,
        });
      }
    }
  }

  /** 设备会主动断开闲置连接，每 5 秒 ping 一次。 */
  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      try {
        this.send(NS_HEARTBEAT, this.receiverId, { type: 'PING' });
      } catch {
        // 连接已经断了，close 事件会处理。
      }
    }, 5000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  /** 发一条 JSON 消息。 */
  send(namespace: string, destinationId: string, payload: unknown): void {
    const socket = this.socket;
    if (!socket || socket.destroyed) throw new Error('Cast 连接未建立');
    const frame = encodeCastFrame({
      sourceId: this.sourceId,
      destinationId,
      namespace,
      payload: JSON.stringify(payload),
    });
    socket.write(frame);
  }

  onMessage(listener: CastListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * 等一条满足条件的消息。
   *
   * Cast 的应答没有请求 id 可以对应（`requestId` 是设备自己生成的），
   * 只能按「命名空间 + type」匹配，所以这里做成一次性等待。
   */
  /**
   * 等一条满足条件的消息。
   *
   * ## 为什么要接受 `send` 回调
   *
   * 调用方原本都是这个顺序：
   *
   *     const wait = this.connection.waitFor(pred, timeoutMs);
   *     this.connection.send(...);        // ← 这里可能同步抛错
   *     const response = await wait;
   *
   * `send()` 在 socket 为 null / 已 destroy 时抛「Cast 连接未建立」。
   * 抛了之后 `wait` 这个 promise 没人 await、也没人 catch，而它的
   * 定时器 8~15 秒后 `reject` → **未捕获的 promise rejection**。
   * Electron 主进程会打 `UnhandledPromiseRejection`，同时那个
   * listener 在这段时间里还挂在 `listeners` 上。
   *
   * 把发送动作交给 `waitFor` 之后，顺序变成「先注册 → 再发送 →
   * 发送失败立刻清理并 reject」，不会有悬挂的 promise。
   */
  waitFor(
    predicate: (message: CastMessage & { json: Record<string, unknown> }) => boolean,
    timeoutMs = 8000,
    send?: () => void,
  ): Promise<CastMessage & { json: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let off: () => void = () => {};

      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        off();
        fn();
      };

      const timer = setTimeout(() => {
        finish(() => reject(new Error('等待设备应答超时')));
      }, timeoutMs);

      off = this.onMessage((message) => {
        let json: Record<string, unknown>;
        try {
          json = JSON.parse(message.payload) as Record<string, unknown>;
        } catch {
          return;
        }
        if (!predicate({ ...message, json })) return;
        finish(() => resolve({ ...message, json }));
      });

      if (send) {
        try {
          send();
        } catch (error) {
          finish(() => reject(error instanceof Error ? error : new Error(String(error))));
        }
      }
    });
  }

  close(): void {
    this.closed = true;
    this.stopHeartbeat();
    this.listeners.clear();
    try {
      this.socket?.destroy();
    } catch {
      // 已经断了。
    }
    this.socket = null;
  }
}
