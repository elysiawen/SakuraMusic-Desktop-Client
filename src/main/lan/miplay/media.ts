/**
 * 小米妙播音频打包管线：
 *
 * AAC-LC AU（裸字节，不带 ADTS 头，固定 1024 samples @ 48kHz stereo ≈ 21.33ms）
 *   → prepend ADTS（7 字节，profile=LC, sf=48k, ch=2）
 *   → PES 封装（PTS 90kHz）
 *   → MPEG-TS 分片（188 字节包，带 CRC32_MPEG）
 *   → RTP 头（PT=33 MP2T, SSRC=0xDEADBEEF）
 *   → TCP `$`+24bit length interleaved
 *
 * 协议字段值全部硬编码，和 cozyting 实测兼容。
 */

/* ---------------- ADTS ---------------- */

/**
 * ADTS 7 字节头。AAC-LC 48kHz stereo 无 CRC。
 *
 * 固定字段：FF F9 4C 80 FC（sync+profile+sf+ch_cfg+no_crc）
 * 动态字段：length（3 个字节位）+ adts_frame（7th byte）
 */
export function prependAdts(raw: Buffer): Buffer {
  const len = raw.length + 7;
  if (len > 0x1fff) throw new Error(`AAC AU too large for ADTS: ${len}`);
  const out = Buffer.alloc(len);
  out[0] = 0xff;
  out[1] = 0xf1; // MPEG-4 (ID=0)。0xf9 是 MPEG-2，AAC-LC 不能用
  out[2] = 0x4c; // profile=1(LC) + sf_idx=3(48k) + private=0 + ch_cfg 高位=0
  out[3] = 0x80 + ((len >> 11) & 0x03); // ch_cfg 低 2 位=2 + length 高位
  out[4] = (len >> 3) & 0xff; // length 中 8 位
  out[5] = ((len & 0x07) << 5) | 0x1f; // length 低位 + adts_frame()=11111
  out[6] = 0xfc; // protection_absent=1 + rfa=11
  raw.copy(out, 7);
  return out;
}

/* ---------------- CRC32 (MPEG) ---------------- */

/** 多项式 0x04C11DB7，初值 0xFFFFFFFF，按位处理 MSB first。 */
function crc32Mpeg(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] << 24;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x80000000) ? ((crc << 1) ^ 0x04c11db7) & 0xffffffff : (crc << 1) & 0xffffffff;
    }
  }
  return crc >>> 0;
}

/* ---------------- MPEG-TS ---------------- */

const PID_PAT = 0x0000;
const PID_PMT = 0x0100;
const PID_PCR = 0x1000;
const PID_AUDIO = 0x1100;
const STREAM_TYPE_AAC_ADTS = 0x0f;

/** 写入 TS 包 header：sync=0x47, PID(13), pusi, afc(4bit), cc(4bit)。 */
function tsHeader(pkt: Buffer, pid: number, pusi: boolean, afc: number, cc: number): void {
  pkt[0] = 0x47;
  pkt[1] = ((pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f)) & 0xff;
  pkt[2] = pid & 0xff;
  pkt[3] = ((afc & 0x0f) << 4) | (cc & 0x0f);
}

/** 构造一个带 CRC 的 Psi section（用于 PAT / PMT）。 */
function psiPacket(pid: number, sectionWithoutCrc: Buffer, cc: { v: number }): Buffer {
  const pkt = Buffer.alloc(188, 0xff);
  tsHeader(pkt, pid, true, 1, cc.v);
  cc.v = (cc.v + 1) & 0x0f;
  pkt[4] = 0; // pointer_field
  sectionWithoutCrc.copy(pkt, 5);
  const crc = crc32Mpeg(sectionWithoutCrc);
  pkt.writeUInt32BE(crc, 5 + sectionWithoutCrc.length);
  return pkt;
}

/** PAT（固定内容：一个 program → PMT PID）。 */
export function pat(cc: { v: number }): Buffer {
  const section = Buffer.from([
    0x00, // table_id
    0xb0, 0x0d, // section_length = 13
    0x00, 0x00, // transport_stream_id
    0xc3, // version(1) + current(1)
    0x00, 0x00, // section_number + last_section_number
    0x00, 0x01, // program_number
    0xe0 | ((PID_PMT >> 8) & 0x1f), PID_PMT & 0xff, // PMT PID
  ]);
  return psiPacket(PID_PAT, section, cc);
}

/** PMT（固定内容：PID PCR + PID_AUDIO, stream_type=0x0f AAC-ADTS）。 */
export function pmt(cc: { v: number }): Buffer {
  const section = Buffer.from([
    0x02, // table_id
    0xb0, 0x12, // section_length = 18
    0x00, 0x01, // program_number
    0xc3, // version + current
    0x00, 0x00, // section + last_section
    0xe0 | ((PID_PCR >> 8) & 0x1f), PID_PCR & 0xff, // PCR PID
    0xf0, 0x00, // program_info_length = 0
    STREAM_TYPE_AAC_ADTS,
    0xe0 | ((PID_AUDIO >> 8) & 0x1f), PID_AUDIO & 0xff, // audio PID
    0xf0, 0x00, // stream_info_length = 0
  ]);
  return psiPacket(PID_PMT, section, cc);
}

/** 独立 PCR 包。pcr_27mhz = 27MHz 时钟值。 */
export function pcrPacket(pcr27Mhz: number): Buffer {
  const pkt = Buffer.alloc(188, 0xff);
  tsHeader(pkt, PID_PCR, true, 2, 0); // cc 固定 0（独立 PCR 不参与 continuity）
  pkt[4] = 183; // adaptation_field_length
  pkt[5] = 0x10; // flags: PCR only
  /*
   * PCR 模数是 2^33 * 300 —— 必须用 `2 ** 33`，不能用 `1 << 33`。
   *
   * JavaScript 的位运算只有 32 位：`1 << 33` 会被截断成 `1 << 1`，等于 **2**，
   * 于是模数变成 600，任何 PCR 值取模后都接近 0。电视收到的 PCR 恒为 0，
   * 时钟参考失效，无法排程播放。
   *
   * Python 的 `1 << 33` 是真正的 8589934592，没有这个陷阱。
   */
  const pcr = pcr27Mhz % (2 ** 33 * 300);
  const base = Math.floor(pcr / 300);
  const ext = pcr % 300;
  pkt[6] = (base >> 25) & 0xff;
  pkt[7] = (base >> 17) & 0xff;
  pkt[8] = (base >> 9) & 0xff;
  pkt[9] = (base >> 1) & 0xff;
  pkt[10] = ((base & 1) << 7) | 0x7e | ((ext >> 8) & 1);
  pkt[11] = ext & 0xff;
  return pkt;
}

/**
 * PES 封装：ADTS + PTS（90kHz）。
 *
 * 布局（与参考实现逐字节一致）：
 *   00 00 01 c0 | len16 | 84 80 07 | PTS(5B) | ff ff | ADTS
 *
 * `PES_packet_length` = start code 之后的字节数，即 flags(1) + header_len(1)
 * + PTS(5) + 填充(2) + 载荷。参考实现写作 `3 + 7 + len(adts)`：3 是
 * `84 80 07` 三个字节，7 是 header_data_length，两者重叠了 3 字节但结果相同
 * —— 因为 3 + 7 恰好等于 1+1+5+2+1 的凑整。这里写成展开形式，避免再被误读。
 */
export function pesFromAdts(adts: Buffer, pts90k: number): Buffer {
  /*
   * PTS 是 33 位，要按 2^33 取模。
   *
   * `pts90k & 0x1ffffffff` 是错的：JS 的位运算会先把操作数转成 32 位
   * 有符号整数，而 `0x1ffffffff | 0 === -1`，所以这行等价于
   * `ToInt32(pts90k)`——**第 33 位被丢掉**。
   *
   * 触发条件是 `pts90k > 2^32`，即媒体位置超过 47700 秒（13.2 小时）。
   * 当前音乐场景不可达，但注释明确写「33 位」，实现要对得上，
   * 免得以后加长音频/视频时踩。
   */
  const PTS_MOD = 0x200000000; // 2^33
  const pts = ((pts90k % PTS_MOD) + PTS_MOD) % PTS_MOD;
  const HEADER_DATA_LEN = 7; // PTS(5) + ff ff
  // PES_packet_length 从 stream_id 起算，不含 3 字节 start code
  const pesLen = 3 + HEADER_DATA_LEN + adts.length;
  // 总缓冲 = 3(start code) + 2(length) + 1(flags1) + 1(flags2) + 1(hdrlen)
  //          + HEADER_DATA_LEN + adts.length
  const v = Buffer.alloc(6 + pesLen);

  v[0] = 0x00; v[1] = 0x00; v[2] = 0x01; v[3] = 0xc0; // start code + stream_id
  v.writeUInt16BE(pesLen, 4); // 不再 -3
  v[6] = 0x84; // data_alignment_indicator
  v[7] = 0x80;
  v[8] = HEADER_DATA_LEN;
  // PTS 5 字节
  v[9] = 0x21 | ((pts >> 29) & 0x0e);
  v[10] = (pts >> 22) & 0xff;
  v[11] = (((pts >> 14) & 0xfe) | 1) & 0xff;
  v[12] = (pts >> 7) & 0xff;
  v[13] = (((pts << 1) & 0xfe) | 1) & 0xff;
  v[14] = 0xff; v[15] = 0xff; // stuffing
  adts.copy(v, 16);
  return v;
}

/** 把一个 PES 切成若干个 188 字节 TS 包（PID_AUDIO）。 */
export function packetizePes(pes: Buffer, cc: { v: number }): Buffer[] {
  const out: Buffer[] = [];
  let off = 0;
  let first = true;
  while (off < pes.length) {
    const chunkSize = Math.min(pes.length - off, 184);
    const pkt = Buffer.alloc(188, 0xff);
    if (chunkSize === 184) {
      tsHeader(pkt, PID_AUDIO, first, 1, cc.v);
      pes.copy(pkt, 4, off, off + 184);
    } else {
      tsHeader(pkt, PID_AUDIO, first, 3, cc.v);
      const af = 183 - chunkSize;
      pkt[4] = af;
      if (af > 0) pkt[5] = 0;
      pes.copy(pkt, 5 + af, off, off + chunkSize);
    }
    cc.v = (cc.v + 1) & 0x0f;
    out.push(pkt);
    off += chunkSize;
    first = false;
  }
  return out;
}

/* ---------------- RTP ---------------- */

const PT_MP2T = 33;
const SSRC = 0xdeadbeef;

/**
 * RTP v2, PT=33(MP2T), SSRC=0xDEADBEEF。
 * seq/timestamp 由调用方管理（AU 级递增，PT 单位 90kHz）。
 * marker 位在一串 TS 包最后一个 RTP 设 1 表示边界。
 */
export function rtpPacket(seq: number, ts90k: number, payload: Buffer, marker = false): Buffer {
  const out = Buffer.alloc(12 + payload.length);
  out[0] = 0x80; // V=2 P=0 X=0 CC=0
  out[1] = (marker ? 0x80 : 0) | PT_MP2T;
  out.writeUInt16BE(seq & 0xffff, 2);
  out.writeUInt32BE(ts90k >>> 0, 4);
  out.writeUInt32BE(SSRC, 8);
  payload.copy(out, 12);
  return out;
}

/** TCP interleaved：`$` + 24bit length + RTP packet。长度 ≤ 0xFFFF 才是 RTP interleaved，其他长度是控制通道消息。 */
export function dollar24(rtp: Buffer): Buffer {
  if (rtp.length > 0xffff) throw new Error(`RTP packet too large for interleaved: ${rtp.length}`);
  const out = Buffer.alloc(4 + rtp.length);
  out[0] = 0x24;
  out[1] = (rtp.length >> 16) & 0xff;
  out[2] = (rtp.length >> 8) & 0xff;
  out[3] = rtp.length & 0xff;
  rtp.copy(out, 4);
  return out;
}

/* ---------------- 单次打包 ---------------- */

/**
 * 完整管线：裸 AAC AU → ADTS → PES(pts90k) → TS 包 → 拼成一个 RTP payload → 返回 TCP interleaved 帧。
 *
 * pats/pmts 通常在推流开始前先发一次，后面每 10 秒或每个 PCR 周期更新即可。
 * 这里提供一个 `packetizeOne` 工具，把 AU + seq + ts 打成可直接写入 audio socket 的完整帧。
 */
export interface PacketizerState {
  /** AUDIO PID 的 continuity counter（4 bit，0..15 循环）。 */
  audioCc: { v: number };
  /** PAT / PMT 各自的 cc，必须跨 AU 持续递增。 */
  patCc: { v: number };
  pmtCc: { v: number };
  /** 最近一次生成的 PAT / PMT 包（用于打印和调试）。 */
  pat: Buffer;
  pmt: Buffer;
  /** RTP seq（每发一个 RTP 包 +1，16 位回绕）。 */
  rtpSeq: number;
  /** 已发送的 AU 数，决定 PSI 何时重发。 */
  auIndex: number;
}

export function createPacketizerState(): PacketizerState {
  const patCc = { v: 0 };
  const pmtCc = { v: 0 };
  return {
    audioCc: { v: 0 },
    patCc,
    pmtCc,
    pat: pat(patCc),
    pmt: pmt(pmtCc),
    rtpSeq: 0,
    auIndex: 0,
  };
}

/** 每个 RTP 包承载的 TS 包数（参考实现固定 7 个）。 */
export const TS_PER_RTP = 7;
const RTP_PAYLOAD_MAX = TS_PER_RTP * 188;

/**
 * PSI 重发节奏（参考实现）：第 0 个 AU 发一次，之后从第 13 个起每 5 个发一次。
 *
 * 不是每个 AU 都发 —— 每帧都塞 PAT/PMT 会白占带宽，电视也会当成重复包。
 */
export function tablesDue(auIndex: number): boolean {
  return auIndex === 0 || (auIndex >= 13 && (auIndex - 13) % 5 === 0);
}

/**
 * 把一个 AU 打成若干 TCP interleaved 帧。
 *
 * 每个 RTP 包最多 7 个 TS 包，最后一个 RTP 置 marker 位。
 * PCR 每个 AU 都发（参考实现如此），PTS 用调用方给的墙钟对齐值。
 */
export function packetizeAu(
  au: Buffer,
  ptsUs: number,
  /** 保留参数以兼容调用方。PCR 现在固定跟着 PAT/PMT 走，见下方注释。 */
  _includePcr: boolean,
  state: PacketizerState,
  /**
   * 墙钟时刻（µs）。PCR 用这个值算。
   *
   * 不给就取当前时间。显式传入是为了可测试——和 Python 的
   * `packetize(raw_aac, pts_us=None, now_us=None)` 签名一致，
   * 测试时钉住时钟就能逐字节比对。
   */
  nowUs?: number,
): Buffer[] {
  /*
   * PTS 换算：µs → 90 kHz。
   *
   *   90kHz = ptsUs * 90 / 1000        （不是 /1_000_000！）
   *
   * 90 kHz 表示每秒 90000 个 tick，所以 1 µs = 0.09 tick。
   * 之前写成 `ptsUs * 90 / 1_000_000`，等于又除了 1000，
   * AU 1 算出 PTS=2 而不是 1919 —— 整条流的 PTS 几乎全是 0，
   * 电视完全无法排程，这是「投送成功但没声音」的根因。
   *
   * 参考实现：pts_90k = pts_us * 90 // 1000
   */
  const pts90k = Math.floor(ptsUs * 90 / 1000);

  /*
   * PCR 用**墙钟**，不是媒体时间。
   *
   * 参考实现：pcr_27mhz = now_us * 27 % (2^33 * 300)
   * PCR 是接收端的参考时钟，跟真实时间走，不能跟 PTS 走。
   * 之前用 `ptsUs * 27_000_000 / 1_000_000` 算，PCR 变成跟着 PTS 走，
   * 完全失去时钟参考的作用。
   */
  const wallUs = nowUs ?? Date.now() * 1000;
  const pcr27mhz = Math.floor(wallUs * 27) % (2 ** 33 * 300);

  const tsChunks: Buffer[] = [];
  /*
   * PCR 只在发表的时候一起发。
   *
   * 参考实现 `Packetizer.packetize` 里 PCR 和 PAT/PMT 是同一个 if 分支：
   *
   *     if self.tables_due(self.au_index):
   *         ts_bytes += pat(...)
   *         ts_bytes += pmt(...)
   *         ts_bytes += pcr_packet(pcr_27mhz)
   *     ts_bytes += pes(...)
   *
   * 没有 else 分支。之前给非表 AU 也塞了一个 PCR 包，
   * 每个 AU 都多 188 字节，TS 包数和参考实现完全对不上。
   */
  if (tablesDue(state.auIndex)) {
    state.pat = pat(state.patCc);
    state.pmt = pmt(state.pmtCc);
    tsChunks.push(state.pat);
    tsChunks.push(state.pmt);
    tsChunks.push(pcrPacket(pcr27mhz));
  }

  const adts = prependAdts(au);
  const pes = pesFromAdts(adts, pts90k);
  tsChunks.push(...packetizePes(pes, state.audioCc));

  const tsBytes = Buffer.concat(tsChunks);
  const out: Buffer[] = [];
  const total = Math.ceil(tsBytes.length / RTP_PAYLOAD_MAX);
  for (let i = 0; i < total; i++) {
    const chunk = tsBytes.subarray(i * RTP_PAYLOAD_MAX, (i + 1) * RTP_PAYLOAD_MAX);
    const isLast = i === total - 1;
    const rtp = rtpPacket(state.rtpSeq, pts90k, chunk, isLast);
    state.rtpSeq = (state.rtpSeq + 1) & 0xffff;
    out.push(dollar24(rtp));
  }

  state.auIndex += 1;
  return out;
}
