/**
 * 音频容器嗅探。
 *
 * **为什么必须有这个文件**：实测发现两个平台的 CDN 会把无损流标错 ——
 * 网易云返回 FLAC 却写 `Content-Type: audio/mpeg`，QQ 音乐写 `audio/x-ogg`。
 * DLNA 渲染器严格按 Content-Type 选解码器，标成 MP3 就按 MP3 解，解不出来直接
 * 停止播放（实测那台 Redmi 电视：`state=STOPPED, duration=00:00:00`，一声不响）。
 *
 * 所以投送路径上**一律不信上游的 Content-Type**，按文件头重写。
 * 这里只认 DLNA 设备真正会遇到的容器，不做全能嗅探。
 */

export interface AudioFormat {
  /** 回给渲染器的 MIME。 */
  mime: string;
  /** 便于日志与排查。 */
  ext: string;
}

export const AUDIO_FORMATS = {
  mp3: { mime: 'audio/mpeg', ext: 'mp3' },
  flac: { mime: 'audio/x-flac', ext: 'flac' },
  m4a: { mime: 'audio/mp4', ext: 'm4a' },
  ogg: { mime: 'audio/ogg', ext: 'ogg' },
  wav: { mime: 'audio/wav', ext: 'wav' },
} as const satisfies Record<string, AudioFormat>;

/**
 * 注意 `audio/x-flac` 而不是 `audio/flac`。
 *
 * 实测那台电视的 `GetProtocolInfo` 只列了 `http-get:*:audio/x-flac:*`，
 * 传 `audio/flac` 它会直接拒绝（虽然两者语义相同）。`x-` 前缀是事实标准，
 * 宁可跟设备走。
 */
export const FLAC_MIME = 'audio/x-flac';

function ascii(head: Buffer, start: number, length: number): string {
  return head.subarray(start, start + length).toString('latin1');
}

/**
 * 按文件头判断容器。认不出返回 null —— 调用方应退回上游给的 Content-Type，
 * 而不是瞎猜一个（猜错比不猜更糟：渲染器会用一个错的解码器去解）。
 */
export function sniffAudioFormat(head: Buffer): AudioFormat | null {
  if (head.length < 4) return null;

  if (ascii(head, 0, 4) === 'fLaC') return AUDIO_FORMATS.flac;

  // 少数 FLAC 前面挂了 ID3 标签。要确认 `fLaC` 后面跟着合法的 metadata block 头，
  // 否则会把 MP3 的 ID3 标签里恰好出现的 "fLaC" 文本误认成无损。
  //
  // **`flacAt + 5 <= head.length` 不能省。**
  // `head` 只有 `SNIFF_BYTES` 字节，`fLaC` 落在末尾附近时 `head[flacAt + 4]`
  // 是 undefined，而 `undefined & 0x7f === 0`、`0 <= 6` 成立——检查形同虚设，
  // 直接判成 FLAC。后果是 MP3 被标成 `audio/x-flac`，设备用 FLAC 解码器
  // 去解 MP3，静默停止播放（正是这个文件头描述的故障模式）。
  const flacAt = head.indexOf(Buffer.from('fLaC'), 0);
  if (flacAt > 0 && flacAt + 5 <= head.length && (head[flacAt + 4]! & 0x7f) <= 6) {
    return AUDIO_FORMATS.flac;
  }

  if (ascii(head, 0, 4) === 'OggS') return AUDIO_FORMATS.ogg;
  if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WAVE') return AUDIO_FORMATS.wav;

  // MP4 / M4A：第 4~8 字节是 ftyp。
  if (ascii(head, 4, 4) === 'ftyp') return AUDIO_FORMATS.m4a;

  // ID3 标签开头的基本都是 MP3（少数是挂了 ID3 的 FLAC，上面已排除）。
  if (ascii(head, 0, 3) === 'ID3') return AUDIO_FORMATS.mp3;

  // 裸 MPEG 帧同步：0xFF 后三位为 1（0xE0 掩码）。常见的 0xFFFB / 0xFFF3 / 0xFFF2。
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return AUDIO_FORMATS.mp3;

  return null;
}

/** 需要读多少字节才够判断。16 字节够看魔数，但 FLAC-over-ID3 要往后找。 */
export const SNIFF_BYTES = 64;

/**
 * 从上游给的 Content-Type 里挑一个能用的兜底。
 *
 * 只在嗅探失败时调用。把 `audio/mpeg; charset=UTF-8` 这种带参数的剥干净，
 * 并把已知的错标纠正过来（上游把 FLAC 标成 audio/mpeg 是实测存在的）。
 */
export function normalizeUpstreamMime(contentType: string | null): string | null {
  if (!contentType) return null;
  const mime = contentType.split(';')[0]?.trim().toLowerCase();
  if (!mime || !mime.startsWith('audio/')) return null;
  if (mime === 'audio/flac') return FLAC_MIME;
  return mime;
}
