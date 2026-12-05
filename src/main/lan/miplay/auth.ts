/**
 * 小米妙播 8899 控制通道完整认证 + SafetyData AES 加密。
 *
 * 这是独立于媒体流加密的**命令通道加密层**。所有业务帧（SET_LOCAL_DEVICE_INFO、
 * SET_MIRROR_KEY、OPEN、HEARTBEAT...）在安全握手完成后都要走这个信封。
 *
 * 参考：D:\CodeSpace\xiaomi\miplay_cmd.py（CozyTing 逆向成果）
 */

import crypto from 'node:crypto';

/* ============================================================
 * SafetyData 信封常量
 * ============================================================ */

/** 加密帧载荷前缀——电视据此判断 payload 是安全信封还是明文。 */
export const SAFETY_ENVELOPE_PREFIX = Buffer.from([0x00, 0x07, 0x01, 0xe0]);
/** 信封里 OPack value 类型 = 30。 */
export const OPACK_VALUE_TYPE = 30;
/** Safety 握手 offer 能力 JSON（和参考项目严格对齐）。 */
export const SAFETY_INFO_OFFER =
  '{"authKeyTypes":"1","authAlgorithmTypes":"7",' +
  '"integrityTypes":"1","aesKeyTypes":"1","aesIvTypes":"3"}';

/* ============================================================
 * Legacy 认证（数字挑战 + HMAC-SHA1）——握手的第一步
 * ============================================================ */

/** Legacy HMAC 种子——两端都硬编码为字符串 `0.0.0.0`。 */
const NATIVE_HMAC_SEED = '0.0.0.0';

function legacyKey(): Buffer {
  return Buffer.from(crypto.createHash('md5').update(NATIVE_HMAC_SEED).digest('hex'), 'ascii');
}

/** 判断 0x0028 载荷是不是合法的数字挑战（12~17 位纯 ASCII 数字）。 */
export function isValidLegacyChallenge(payload: Buffer): boolean {
  if (payload.length < 12 || payload.length > 17) return false;
  for (let i = 0; i < payload.length; i++) {
    const b = payload[i];
    if (b < 0x30 || b > 0x39) return false;
  }
  return true;
}

/** 计算 Legacy 应答：`lowercase_hex(HMAC-SHA1(key, challenge))`（40 字节十六进制文本）。 */
export function legacyChallengeResponse(challenge: Buffer): Buffer {
  const hmac = crypto.createHmac('sha1', legacyKey());
  hmac.update(challenge);
  return Buffer.from(hmac.digest('hex').toLowerCase(), 'ascii');
}

/* ============================================================
 * authKey 派生（四元组 → 数字位 a-j 映射 → MD5）
 * ============================================================ */

/**
 * 从连接四元组派生 8899 命令通道 authKey（32 hex chars）。
 *
 * 参考 miplay_cmd.py::derive_auth_key：
 *   concat = receiver_ip + receiver_port + sender_ip + sender_port
 *   mapped = 把每个 '0'-'9' 字符替换成 'a'-'j'（ord(c) - ord('0') + ord('a')）
 *   authKey = lowercase_hex(MD5(mapped_as_utf8))
 *
 * 这个 key 用于 Safety 握手的 HMAC，之后 AES 信封的 key 也是同一个。
 */
export function deriveAuthKey(
  receiverIp: string,
  receiverPort: number,
  senderIp: string,
  senderPort: number,
): string {
  const concat = `${receiverIp}${receiverPort}${senderIp}${senderPort}`;
  let mapped = '';
  for (const c of concat) {
    if (c >= '0' && c <= '9') {
      mapped += String.fromCharCode(c.charCodeAt(0) - '0'.charCodeAt(0) + 'a'.charCodeAt(0));
    } else {
      mapped += c;
    }
  }
  return crypto.createHash('md5').update(mapped, 'utf8').digest('hex');
}

/* ============================================================
 * Integrity CRC-32（多项式 0x04C11DB7，byte-swapped table）
 * ============================================================ */

let INTEGRITY_TABLE: Uint32Array | null = null;

function buildIntegrityTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = (i << 24) >>> 0;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x80000000) !== 0) {
        crc = ((crc << 1) ^ 0x04c11db7) >>> 0;
      } else {
        crc = (crc << 1) >>> 0;
      }
    }
    // Python: int.from_bytes(crc.to_bytes(4, "big"), "little")
    // 即 把 crc 的 4 字节按大端读，再按小端解释——等价于翻转字节顺序
    table[i] =
      ((crc & 0xff) << 24) |
      ((crc & 0xff00) << 8) |
      ((crc & 0xff0000) >>> 8) |
      ((crc & 0xff000000) >>> 24) >>> 0;
  }
  return table;
}

function computeIntegrity(data: Buffer): number {
  if (!INTEGRITY_TABLE) INTEGRITY_TABLE = buildIntegrityTable();
  let acc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    acc = (INTEGRITY_TABLE![(acc & 0xff) ^ data[i]] ^ ((acc >>> 8) & 0xffffff)) >>> 0;
  }
  return acc >>> 0;
}

/* ============================================================
 * OPack（0x1400/0x1401/0x1402/0x1403 的载荷封装）
 * ============================================================ */

export function opackWrap(tag: string, data: Buffer): Buffer {
  const out = Buffer.alloc(1 + tag.length + 1 + 4 + data.length);
  let i = 0;
  out[i++] = tag.length;
  out.write(tag, i, 'ascii');
  i += tag.length;
  out[i++] = OPACK_VALUE_TYPE;
  out.writeUInt32BE(data.length, i);
  i += 4;
  data.copy(out, i);
  return out;
}

export interface OPackUnwrapped {
  tag: string;
  type: number;
  data: Buffer;
}

export function opackUnwrap(body: Buffer): OPackUnwrapped {
  const tagLen = body[0];
  const tag = body.subarray(1, 1 + tagLen).toString('utf8');
  const type = body[1 + tagLen];
  const dataLen = body.readUInt32BE(2 + tagLen);
  const data = Buffer.from(body.subarray(6 + tagLen, 6 + tagLen + dataLen));
  return { tag, type, data };
}

/* ============================================================
 * SafetyData AES-128-CBC 信封
 * ============================================================ */

/** 一个方向的 CBC 链（发或收各一个，IV 互不影响）。 */
export class DirectionalCipher {
  private key: Buffer;
  private iv: Buffer;

  constructor(keyHexOrBuffer: string | Buffer, iv?: string | Buffer) {
    const rawKey = Buffer.isBuffer(keyHexOrBuffer)
      ? keyHexOrBuffer
      : Buffer.from(keyHexOrBuffer, 'ascii');
    // key 是 32 hex chars（ASCII），取前 16 字节就是 AES-128 key
    this.key = rawKey.subarray(0, 16);
    if (iv) {
      const rawIv = Buffer.isBuffer(iv) ? iv : Buffer.from(iv, 'ascii');
      this.iv = rawIv.subarray(0, 16);
    } else {
      this.iv = Buffer.from(this.key);
    }
  }

  /**
   * 加密并封成 SafetyData 信封。
   * 信封结构：`00 07 01 e0 | pad(1B) | integrity(u32BE) | ciphertext`
   * pad = 16 - (len % 16)；AES 明文末尾补 pad 个 0。
   * IV 在加密前 = 上一次密文末 16 字节，加密后更新为本密文末 16 字节。
   */
  seal(plaintext: Buffer): Buffer {
    const pad = 16 - (plaintext.length & 0x0f);
    const padded = Buffer.alloc(plaintext.length + pad);
    plaintext.copy(padded);
    // 用 crypto.createCipheriv 做 AES-128-CBC
    const cipher = crypto.createCipheriv('aes-128-cbc', this.key, this.iv);
    cipher.setAutoPadding(false);
    const ct = Buffer.concat([cipher.update(padded), cipher.final()]);
    // 更新 IV = 密文末 16 字节
    this.iv = Buffer.from(ct.subarray(ct.length - 16));
    // 信封前缀 + pad + integrity + 密文
    const env = Buffer.alloc(SAFETY_ENVELOPE_PREFIX.length + 1 + 4 + ct.length);
    let i = 0;
    SAFETY_ENVELOPE_PREFIX.copy(env, i);
    i += SAFETY_ENVELOPE_PREFIX.length;
    env[i++] = pad;
    env.writeUInt32BE(computeIntegrity(ct), i);
    i += 4;
    ct.copy(env, i);
    return env;
  }

  /**
   * 拆信封 + AES 解密。
   * 会验证 integrity，失败抛错。
   */
  open(body: Buffer): Buffer {
    if (body.length < 25) throw new Error(`envelope too short: ${body.length}`);
    if (!body.subarray(0, 4).equals(SAFETY_ENVELOPE_PREFIX)) {
      throw new Error('bad SafetyData envelope prefix');
    }
    const pad = body[4];
    const integrity = body.readUInt32BE(5);
    const ct = body.subarray(9);
    if (integrity !== computeIntegrity(ct)) {
      throw new Error('SafetyData integrity mismatch');
    }
    // 更新 IV 为密文末 16 字节（解密之后要在同方向上延续 IV 链）
    // 注意：解密时用的 iv 是"上一次"的 IV，即当前的 this.iv
    const decipher = crypto.createDecipheriv('aes-128-cbc', this.key, this.iv);
    decipher.setAutoPadding(false);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
    // 更新 IV 为本密文末 16 字节（下次继续用）
    this.iv = Buffer.from(ct.subarray(ct.length - 16));
    // 去掉 pad 个 0
    if (pad === 0 || pad > 16 || pad > plain.length) {
      throw new Error(`bad pad: ${pad}`);
    }
    return Buffer.from(plain.subarray(0, plain.length - pad));
  }
}

/** 判断 payload 是否是 SafetyData 加密信封。 */
export function isSafetyEnvelope(payload: Buffer): boolean {
  return payload.length >= 4 && payload.subarray(0, 4).equals(SAFETY_ENVELOPE_PREFIX);
}

/* ============================================================
 * HMAC 认证算法选择（authAlgorithmType → HMAC 变体）
 * ============================================================ */

export function hmacAuth(authKeyHex: string, msgHexOrUtf8: string, alg: number): string {
  const keyBuf = Buffer.from(authKeyHex, 'ascii');
  let msgBuf: Buffer;
  // msg 可能是 hex 字符串（如 authMsg nonce）或 utf8（如 authMsgAck 输入）
  // 这里简化：调用方统一传 Buffer
  msgBuf = Buffer.from(msgHexOrUtf8, 'ascii');
  let hmac: crypto.Hmac;
  if (alg === 1) hmac = crypto.createHmac('md5', keyBuf);
  else if (alg === 2) hmac = crypto.createHmac('sha1', keyBuf);
  else hmac = crypto.createHmac('sha256', keyBuf); // 默认 4 = SHA256
  hmac.update(msgBuf);
  return hmac.digest('hex');
}

export function hmacAuthBuf(authKeyHex: string, msgBuf: Buffer, alg: number): string {
  const keyBuf = Buffer.from(authKeyHex, 'ascii');
  let hmac: crypto.Hmac;
  if (alg === 1) hmac = crypto.createHmac('md5', keyBuf);
  else if (alg === 2) hmac = crypto.createHmac('sha1', keyBuf);
  else hmac = crypto.createHmac('sha256', keyBuf);
  hmac.update(msgBuf);
  return hmac.digest('hex');
}

/** 生成 authMsg nonce：MD5(current_microseconds).hex()，和参考项目一致。 */
export function newAuthMsg(): string {
  const nowUs = BigInt(Date.now()) * 1000n;
  return crypto.createHash('md5').update(nowUs.toString()).digest('hex');
}
