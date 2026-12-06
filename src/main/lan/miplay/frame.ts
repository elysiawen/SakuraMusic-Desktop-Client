/**
 * 小米妙播 8899 控制通道帧编解码。
 *
 * 帧头：`'$'(0x24) | command:u16BE | sequence:u16BE | payloadLen:u32BE | payload`
 *
 * 现代 Safety 链路的加密帧以前缀 `00 07 01 e0` 开头（由 auth.ts 的 SafetyData 处理，
 * 本文件只负责外层 `$` 帧，加密载荷当作 opaque payload 透传）。
 */

export const FRAME_MAGIC = 0x24;
export const FRAME_HEADER_LEN = 9;
export const MAX_PAYLOAD = 4 * 1024 * 1024;

export interface MiPlayFrame {
  /** 命令号（大端 16 位，含 0x00 基础域和 0x14 Safety 域）。 */
  command: number;
  /** 序号，请求和应答必须匹配。 */
  sequence: number;
  /** 载荷（通常是 JSON 文本或 TLV）。 */
  payload: Buffer;
}

/* ---------------- 帧读写 ---------------- */

export function encodeFrame(frame: MiPlayFrame): Buffer {
  const buf = Buffer.allocUnsafe(FRAME_HEADER_LEN + frame.payload.length);
  buf[0] = FRAME_MAGIC;
  buf.writeUInt16BE(frame.command, 1);
  buf.writeUInt16BE(frame.sequence, 3);
  buf.writeUInt32BE(frame.payload.length, 5);
  frame.payload.copy(buf, FRAME_HEADER_LEN);
  return buf;
}

export function decodeFrame(buf: Buffer, offset = 0): { frame: MiPlayFrame; consumed: number } {
  if (buf.length - offset < FRAME_HEADER_LEN) throw new Error('buffer too short for frame header');
  if (buf[offset] !== FRAME_MAGIC) throw new Error(`bad magic ${buf[offset].toString(16)} (expected 24)`);
  const command = buf.readUInt16BE(offset + 1);
  const sequence = buf.readUInt16BE(offset + 3);
  const len = buf.readUInt32BE(offset + 5);
  if (len > MAX_PAYLOAD) throw new Error(`payload too large: ${len}`);
  const total = offset + FRAME_HEADER_LEN + len;
  if (buf.length < total) throw new Error('buffer too short for full frame');
  const payload = buf.subarray(offset + FRAME_HEADER_LEN, total);
  return { frame: { command, sequence, payload: Buffer.from(payload) }, consumed: total - offset };
}

/** 从 socket 上读一帧：可能跨多次 recv，所以要积累到 header_len + payload_len 为止。 */
export async function readFrameFromStream(stream: NodeJS.ReadableStream): Promise<MiPlayFrame> {
  const chunks: Buffer[] = [];
  let buffered = 0;
  let totalNeeded = FRAME_HEADER_LEN; // 先攒 header

  while (true) {
    // 如果已经够了就停下来解析
    if (buffered >= totalNeeded) {
      const combined = Buffer.concat(chunks, buffered);
      if (buffered < totalNeeded) continue;

      // header 刚攒够 → 解出 payload_len 算总长度
      if (totalNeeded === FRAME_HEADER_LEN) {
        const len = combined.readUInt32BE(5);
        if (len > MAX_PAYLOAD) throw new Error(`payload too large: ${len}`);
        totalNeeded = FRAME_HEADER_LEN + len;
        if (buffered < totalNeeded) continue;
      }

      return decodeFrame(combined, 0).frame;
    }

    // 等更多数据
    const next: Buffer | null = await new Promise((resolve, reject) => {
      const onData = (chunk: Buffer): void => {
        stream.off('error', onError);
        stream.off('end', onEnd);
        resolve(chunk);
      };
      const onError = (err: Error): void => {
        stream.off('data', onData);
        stream.off('end', onEnd);
        reject(err);
      };
      const onEnd = (): void => {
        stream.off('data', onData);
        stream.off('error', onError);
        resolve(null);
      };
      stream.once('data', onData);
      stream.once('error', onError);
      stream.once('end', onEnd);
    });

    if (!next) throw new Error('stream ended mid-frame');
    chunks.push(next);
    buffered += next.length;
  }
}

/* ---------------- 标量/字符串编码辅助 ---------------- */

/** 把 JSON 文本 frame 化。 */
export function textFrame(command: number, sequence: number, text: string): MiPlayFrame {
  return { command, sequence, payload: Buffer.from(text, 'utf8') };
}

/** 空载荷 frame。 */
export function emptyFrame(command: number, sequence: number): MiPlayFrame {
  return { command, sequence, payload: Buffer.alloc(0) };
}

/** SetVolume 载荷：裸 4 字节 u32BE（0..100，超范围截断到 100）。 */
export function encodeVolume(level: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(Math.min(Math.max(level, 0), 100), 0);
  return buf;
}

/** GetVolume_Ack / GetState_Ack / GetMirrorMode_Ack 可能是 4 字节或 5 字节标量。 */
export function decodeScalar(payload: Buffer): number | undefined {
  if (payload.length === 4) {
    return payload.readUInt32BE(0);
  }
  if (payload.length === 5 && payload[0] === 0) {
    return payload.readUInt32BE(1);
  }
  return undefined;
}

export function decodeVolumeAck(payload: Buffer): number | undefined {
  const v = decodeScalar(payload);
  if (v === undefined) return undefined;
  return Math.min(v, 255);
}

/**
 * NOTIFY 载荷：`len:u8 | label | type:u8 | value`。
 *
 * 支持的 type：
 *   - `0x03` = 1 字节整数，例 `state=2`、`first-audiopcm=1`
 *   - `0x07` = u32be，例 `volume=55` → `06 'volume' 07 00 00 00 37`
 *
 * `0x07` 是音量通知的格式，来自 sound-share 的实测断言
 * （`protocol.rs` 的 `volume_notification_matches_reference_receiver_wire_format`：
 * `volume_notification(55) == 06766f6c756d650700000037`）。
 *
 * 原来只认 `0x03`，音量通知 `0x07` 会被解成 `value: undefined`。
 */
export function decodeNotify(payload: Buffer): { label: string; value: number | undefined } | undefined {
  if (payload.length === 0) return undefined;
  const labelLen = payload[0];
  if (labelLen === 0 || payload.length < labelLen + 1) return undefined;
  const label = payload.subarray(1, 1 + labelLen).toString('utf8');
  const typeIdx = 1 + labelLen;
  const type = payload[typeIdx];
  let value: number | undefined;
  if (type === 0x03 && payload.length > typeIdx + 1) {
    value = payload[typeIdx + 1];
  } else if (type === 0x07 && payload.length >= typeIdx + 5) {
    value = payload.readUInt32BE(typeIdx + 1);
  }
  return { label, value };
}

/* ---------------- KV TLV（GetDeviceInfo 应答） ---------------- */

/** type 0x0c = len:u16BE + UTF-8；type 0x03 = 1 字节整数；遇未知类型立即停止。 */
export function decodeKv(payload: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  // 部分应答前面带 3 字节前缀 `00 | totalLen:u16BE`（totalLen = 整体 payload - 3）
  // 跳过它不影响解析，我们直接扫 TLV。
  if (payload.length >= 3 && payload[0] === 0) {
    const totalLen = payload.readUInt16BE(1);
    if (totalLen + 3 === payload.length) i = 3;
  }

  while (i < payload.length) {
    const keyLen = payload[i];
    if (keyLen === 0 || i + 1 + keyLen + 1 > payload.length) break;
    i += 1;
    const key = payload.subarray(i, i + keyLen).toString('utf8');
    i += keyLen;
    const type = payload[i];
    i += 1;
    let val: string;
    if (type === 0x03) {
      if (i >= payload.length) break;
      val = String(payload[i]);
      i += 1;
    } else if (type === 0x0c) {
      if (i + 2 > payload.length) break;
      const n = payload.readUInt16BE(i);
      i += 2;
      if (i + n > payload.length) break;
      val = payload.subarray(i, i + n).toString('utf8');
      i += n;
    } else {
      break;
    }
    out[key] = val;
  }
  return out;
}

/** 从 GetDeviceInfo 里取 `miName`（用户自定义设备名）。空串归一化成 undefined。 */
export function deviceInfoMiName(payload: Buffer): string | undefined {
  const kv = decodeKv(payload);
  const v = kv.miName?.trim();
  return v ? v : undefined;
}

/** 从 GetDeviceInfo 里取 `roomName`（米家房间名）。 */
export function deviceInfoRoomName(payload: Buffer): string | undefined {
  const kv = decodeKv(payload);
  const v = kv.roomName?.trim();
  return v ? v : undefined;
}

/** 从 GetDeviceInfo 里取 `channel`（center / left / right）。 */
export function deviceInfoChannel(payload: Buffer): string | undefined {
  return decodeKv(payload).channel?.trim() || undefined;
}
