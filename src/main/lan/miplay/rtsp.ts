/**
 * 小米妙播 WFD RTSP 握手。
 *
 * 发送端（本机）作为 RTSP **服务端**，音箱收到 8899 OPEN 后主动连过来。
 * 完整时序（来自 cozyting 实测）：
 *
 *  S→R  OPTIONS * RTSP/1.0 (CSeq=1, Require: org.wfa.wfd1.0, wfd_timer_server_port:<u32 ip>:<udp port>)
 *  R→S  200 OK (CSeq=1)               // 应答
 *  R→S  OPTIONS * RTSP/1.0            // 音箱也发 OPTIONS 探测
 *  S→R  200 OK (CSeq=1)               // 回它的 OPTIONS
 *  S→R  GET_PARAMETER rtsp://localhost/wfd1.0 (CSeq=2)
 *       body: wfd_video_formats\r\nwfd_audio_codecs\r\nwfd_client_rtp_ports\r\n...
 *  R→S  200 OK + body                  // 音箱能力；必须含 "wfd_audio_codecs: AAC 00000001 00"
 *  S→R  SET_PARAMETER rtsp://localhost/wfd1.0 (CSeq=3)
 *       body: wfd_audio_codecs: AAC 00000001 00\r\n
 *            wfd_client_rtp_ports: RTP/AVP/TCP;interleaved mode=play\r\n
 *            wfd_presentation_URL: rtsp://<local_ip>/wfd1.0/streamid=0 none\r\n
 *  R→S  200 OK (CSeq=3)
 *  S→R  SET_PARAMETER rtsp://localhost/wfd1.0 (CSeq=4)
 *       body: wfd_trigger_method: SETUP\r\n
 *  R→S  200 OK (CSeq=4)
 *  R→S  SETUP rtsp://localhost/wfd1.0 (CSeq=?, Transport: RTP/AVP/TCP;interleaved=0-1)
 *  S→R  200 OK (CSeq=setup seq, Session=xxx)
 *  R→S  PLAY rtsp://localhost/wfd1.0 (CSeq=?)
 *  S→R  200 OK + Range: npt=now-
 *  S→R  TIME_OFFSET rtsp://localhost/wfd1.0 (CSeq=5, TimeOffset:<us>)
 *       ↑ 这个 TimeOffset 是起播同步基准；多设备场景要等所有音箱都到这再定值
 *  R→S  200 OK (CSeq=5)
 *
 * 运行期：
 *  - 音箱周期发 OPTIONS / GET_PARAMETER（保活），回 200 即可
 *  - 偶发 VIDEO_LATENCY 请求（无 body 或空），可忽略
 *  - 源端可随时发 TIME_OFFSET（CSeq ≥ 6）更新同步（暂停恢复、切歌时用）
 */

/* ---------------- RTSP 消息 ---------------- */

export interface RtspMessage {
  startLine: string;
  headers: Record<string, string>; // 小写 key
  body: Buffer;
}

export function parseRtspMessage(buf: Buffer): { message: RtspMessage; consumed: number } {
  const textEnd = buf.indexOf('\r\n\r\n');
  if (textEnd === -1) throw new Error('no header terminator in RTSP buffer');
  const headerText = buf.subarray(0, textEnd).toString('ascii');
  const lines = headerText.split('\r\n');
  const startLine = lines[0];
  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const colon = lines[i].indexOf(':');
    if (colon > 0) headers[lines[i].substring(0, colon).trim().toLowerCase()] = lines[i].substring(colon + 1).trim();
  }
  const contentLen = parseInt(headers['content-length'] || '0', 10);
  const bodyStart = textEnd + 4; // \r\n\r\n
  if (buf.length < bodyStart + contentLen) throw new Error('buffer too short for RTSP body');
  const body = Buffer.from(buf.subarray(bodyStart, bodyStart + contentLen));
  const consumed = bodyStart + contentLen;
  return { message: { startLine, headers, body }, consumed };
}

/* ---------------- 消息构造 ---------------- */

const NO_SPACE_HEADERS = new Set(['wfd_timer_server_port', 'TimeOffset']);

function dateString(): string {
  return new Date().toUTCString();
}

function encodeRtsp(startLine: string, headers: [string, string][], body: Buffer): Buffer {
  let s = startLine + '\r\n';
  for (const [k, v] of headers) {
    s += NO_SPACE_HEADERS.has(k) ? `${k}:${v}\r\n` : `${k}: ${v}\r\n`;
  }
  s += '\r\n';
  const headerBuf = Buffer.from(s, 'ascii');
  if (body.length === 0) return headerBuf;
  return Buffer.concat([headerBuf, body]);
}

/* ---------------- 源端（本机）角色 ---------------- */

export interface RtspSourceConfig {
  localIp: string;
  timerPort: number;
  sessionId: string;
}

export class RtspSource {
  constructor(public cfg: RtspSourceConfig) {}

  /** OPTIONS * — 源端发出去的第一条；携带 timer_server_port（u32 ip + udp port）。 */
  m1Options(): Buffer {
    const ipU32 = this.cfg.localIp.split('.').map((n) => parseInt(n, 10)).reduce((acc, n) => (acc << 8) | n, 0);
    return encodeRtsp(
      'OPTIONS * RTSP/1.0',
      [
        ['Date', dateString()],
        ['Server', ''],
        ['CSeq', '1'],
        ['Require', 'org.wfa.wfd1.0'],
        ['wfd_timer_server_port', `${ipU32}:${this.cfg.timerPort}`],
      ],
      Buffer.alloc(0),
    );
  }

  /** 音箱 OPTIONS 的应答。 */
  optionsResponse(cseq: number, withSession = false): Buffer {
    const headers: [string, string][] = [
      ['Date', dateString()],
      ['Server', ''],
      ['CSeq', String(cseq)],
    ];
    if (withSession) headers.push(['Session', `${this.cfg.sessionId};timeout=60`]);
    headers.push(['Public', 'org.wfa.wfd1.0, SETUP, TEARDOWN, PLAY, PAUSE, GET_PARAMETER, SET_PARAMETER']);
    return encodeRtsp('RTSP/1.0 200 OK', headers, Buffer.alloc(0));
  }

  /** GET_PARAMETER — 要求音箱报告音频编码能力。 */
  m3GetCapabilities(): Buffer {
    const body = Buffer.from(
      'wfd_video_formats\r\nwfd_audio_codecs\r\nwfd_client_rtp_ports\r\nwfd_tcp_enable\r\n' +
        'wfd_tcp_multi_session_enable\r\nwfd_image_enable\r\nwfd_dynamic_video_enable\r\n' +
        'wfd_standby_resume_capability\r\nwfd_video_bitrate\r\nwfd_current_video_info\r\n',
      'ascii',
    );
    return encodeRtsp(
      'GET_PARAMETER rtsp://localhost/wfd1.0 RTSP/1.0',
      [
        ['Date', dateString()],
        ['Server', ''],
        ['CSeq', '2'],
        ['Content-Type', 'text/parameters'],
        ['Content-Length', String(body.length)],
      ],
      body,
    );
  }

  /** SET_PARAMETER — 告诉音箱用 AAC + TCP interleaved。 */
  m4SetParams(): Buffer {
    const body = Buffer.from(
      `wfd_audio_codecs: AAC 00000001 00\r\n` +
        `wfd_client_rtp_ports: RTP/AVP/TCP;interleaved mode=play\r\n` +
        `wfd_presentation_URL: rtsp://${this.cfg.localIp}/wfd1.0/streamid=0 none\r\n`,
      'ascii',
    );
    return encodeRtsp(
      'SET_PARAMETER rtsp://localhost/wfd1.0 RTSP/1.0',
      [
        ['Date', dateString()],
        ['Server', ''],
        ['CSeq', '3'],
        ['Content-Type', 'text/parameters'],
        ['Content-Length', String(body.length)],
      ],
      body,
    );
  }

  /** SET_PARAMETER wfd_trigger_method=SETUP — 触发音箱发 SETUP。 */
  m5TriggerSetup(): Buffer {
    const body = Buffer.from('wfd_trigger_method: SETUP\r\n', 'ascii');
    return encodeRtsp(
      'SET_PARAMETER rtsp://localhost/wfd1.0 RTSP/1.0',
      [
        ['Date', dateString()],
        ['Server', ''],
        ['CSeq', '4'],
        ['Content-Type', 'text/parameters'],
        ['Content-Length', String(body.length)],
      ],
      body,
    );
  }

  /** 对音箱 SETUP 的 200 OK（回 Transport 和 Session）。 */
  setupResponse(transport: string): Buffer {
    const t = transport.endsWith(';') ? transport : transport + ';';
    return encodeRtsp(
      'RTSP/1.0 200 OK',
      [
        ['Date', dateString()],
        ['Server', ''],
        ['CSeq', '2'],
        ['Session', `${this.cfg.sessionId};timeout=60`],
        ['Transport', t],
      ],
      Buffer.alloc(0),
    );
  }

  /** PLAY 应答 + Range: npt=now-。 */
  playResponse(): Buffer {
    return encodeRtsp(
      'RTSP/1.0 200 OK',
      [
        ['Date', dateString()],
        ['Server', ''],
        ['CSeq', '3'],
        ['Session', `${this.cfg.sessionId};timeout=60`],
        ['Range', 'npt=now-'],
      ],
      Buffer.alloc(0),
    );
  }

  /** TIME_OFFSET — 起播/运行期同步基准（值为发送端时钟上「媒体 PTS=0 的播放时刻」）。 */
  timeOffset(cseq: number, offsetUs: number): Buffer {
    return encodeRtsp(
      'TIME_OFFSET rtsp://localhost/wfd1.0 RTSP/1.0',
      [
        ['Date', dateString()],
        ['Server', ''],
        ['CSeq', String(cseq)],
        ['Content-Type', 'text/parameters'],
        ['TimeOffset', String(offsetUs)],
        ['Content-Length', '0'],
      ],
      Buffer.alloc(0),
    );
  }

  /** 通用 200 OK（CSeq 匹配即可）。 */
  genericOk(cseq: number): Buffer {
    return encodeRtsp(
      'RTSP/1.0 200 OK',
      [
        ['Date', dateString()],
        ['Server', ''],
        ['CSeq', String(cseq)],
        ['Session', `${this.cfg.sessionId};timeout=60`],
        ['Content-Length', '0'],
      ],
      Buffer.alloc(0),
    );
  }
}
