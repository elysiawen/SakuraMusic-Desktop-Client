import { getConfig } from '../config/store';
import { requestGatewayJson, type GatewayClientOptions } from '../bff/gateway';
import { buildDidlLite, type DidlTrack } from './dlna/didl';
import { normalizeCoverUrl } from './dlna/didl';
import { sniffAudioFormat, SNIFF_BYTES } from './dlna/mime';
import { Renderer, sinkSupportsMime } from './dlna/renderer';

/**
 * 投送编排：从网关拿地址，直接把 **CDN 直链**交给渲染器。
 *
 * 为什么不用网关代理：生产服务器带宽很小，而音频经代理走一遍等于把每首歌都
 * 从服务器上行一次。实测两个平台的 CDN **都不校验 Referer、也不绑定请求 IP**，
 * 所以把 `direct.url` 原样交给渲染器即可 —— 服务器只发几百字节 JSON，
 * 音频由渲染器自己去 CDN 拉，服务器上行音频流量为零。
 *
 * 代价与前提：
 * - 渲染器必须能直接访问公网 CDN（能上网的电视/音箱都行）；
 * - CDN 地址有时效（实测 5 分钟内有效），所以**每次投送都重新 resolve**，不缓存。
 */

export interface CastableTrack {
  key: string;
  title: string;
  /** 已拼好的歌手串。 */
  artist: string;
  album: string;
  cover: string | null;
  durationMs: number;
  platform: string;
  /** 平台内 id。 */
  id: string;
}

export interface CastResult {
  ok: boolean;
  /** 实际使用的音频地址来源：直连 CDN 或网关代理。 */
  route: 'direct' | 'proxy';
  mime: string;
  /** 渲染器是否声明支持这个 MIME。 */
  mimeSupported: boolean;
  /** 失败原因。 */
  error?: string;
}

/** 解析出来的可播放地址。 */
export interface PlayableSource {
  url: string;
  route: 'direct' | 'proxy';
  mime: string;
  /** 直连时上游要求的请求头（少数 CDN 需要）。 */
  headers: Record<string, string>;
}

function gatewayClient(): GatewayClientOptions | null {
  const config = getConfig();
  if (!config.baseUrl) return null;
  return { baseUrl: config.baseUrl, allowInvalidCert: config.allowInvalidCert };
}

/** 把网关返回的相对路径拼成绝对地址（代理兜底时用）。 */
function absolute(baseUrl: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const base = baseUrl.trim().replace(/\/+$/, '');
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

interface ResolveResponse {
  url?: string;
  direct?: { url?: string; headers?: Record<string, string> };
  quality?: string;
  actualQuality?: string;
  trial?: boolean;
}

/**
 * 读文件头判断真实容器。
 *
 * 这一步不能省：实测网易云的无损流 CDN 回 `Content-Type: audio/mpeg` 但内容是 FLAC，
 * 直接信它就等于告诉渲染器「这是 MP3」——渲染器按 MP3 解，解不出来就静默停止。
 */
async function sniffUrl(url: string, headers: Record<string, string> = {}): Promise<string | null> {
  try {
    const response = await fetch(url, {
      headers: { ...headers, Range: `bytes=0-${SNIFF_BYTES - 1}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok && response.status !== 206) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    const format = sniffAudioFormat(buffer);
    return format?.mime ?? null;
  } catch {
    return null;
  }
}

/** 从 DIDL 里抠出标题/歌手（用于「看设备在放什么」）。 */
export function trackFromDidl(metadata: string): { title: string; artist: string; album: string } | null {
  const title = /<dc:title>([\s\S]*?)<\/dc:title>/i.exec(metadata)?.[1];
  if (title === undefined) return null;
  const artist = /<upnp:artist>([\s\S]*?)<\/upnp:artist>/i.exec(metadata)?.[1] ?? '';
  const album = /<upnp:album>([\s\S]*?)<\/upnp:album>/i.exec(metadata)?.[1] ?? '';
  const un = (s: string): string =>
    s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  return { title: un(title), artist: un(artist), album: un(album) };
}

/**
 * 解析出一首曲子真正可播放的地址。
 *
 * 抽成独立函数是因为 Cast 也要用同一套：先问网关要地址，
 * 优先用 CDN 直连（服务器零带宽），再嗅探真实容器。
 * 两个协议唯一的区别只在「怎么把地址交给设备」。
 */
export async function resolvePlayable(
  track: CastableTrack,
  quality = 'high',
): Promise<{ source: PlayableSource } | { error: string }> {
  const client = gatewayClient();
  if (!client) return { error: '还没有配置 Sakura Music 服务器' };

  // 每次都重新解析——CDN 地址有时效，缓存会拿到过期地址。
  let resolved: ResolveResponse;
  try {
    const response = await requestGatewayJson(client, '/api/play/resolve', {
      method: 'POST',
      body: Buffer.from(JSON.stringify({ platform: track.platform, id: track.id, quality })),
      timeoutMs: 15000,
    });
    if (response.status !== 200) {
      const text = response.body.toString('utf8').slice(0, 200);
      return { error: `解析失败：HTTP ${response.status} ${text}` };
    }
    resolved = JSON.parse(response.body.toString('utf8')) as ResolveResponse;
  } catch (error) {
    return { error: `解析失败：${error instanceof Error ? error.message : String(error)}` };
  }

  const directUrl = resolved.direct?.url;
  const proxyUrl = resolved.url ? absolute(client.baseUrl, resolved.url) : null;

  // 选路：直连优先（服务器零带宽），拿不到直连才退回代理。
  let url: string;
  let route: 'direct' | 'proxy';
  let headers: Record<string, string> = {};
  if (directUrl) {
    url = directUrl;
    route = 'direct';
    headers = resolved.direct?.headers ?? {};
  } else if (proxyUrl) {
    url = proxyUrl;
    route = 'proxy';
  } else {
    return { error: '上游没有返回可用播放地址' };
  }

  // 嗅探真实容器。直连时带上游要求的头（有些 CDN 对嗅探请求也挑剔）。
  const sniffed = await sniffUrl(url, route === 'direct' ? headers : {});
  const mime = sniffed ?? 'audio/mpeg';

  return { source: { url, route, mime, headers } };
}

/**
 * 投一首歌到指定渲染器。
 *
 * 流程：resolve → 嗅探真实容器 → 判断渲染器是否支持 → 组 DIDL → SetAVTransportURI → Play
 */
export async function castTrack(
  renderer: Renderer,
  track: CastableTrack,
  quality = 'high',
): Promise<CastResult> {
  // 1-3) 解析地址并嗅探容器。
  const resolved = await resolvePlayable(track, quality);
  if ('error' in resolved) {
    return { ok: false, route: 'direct', mime: '', mimeSupported: false, error: resolved.error };
  }
  const { url: playUrl, route, mime } = resolved.source;

  // 4) 问渲染器支持不支持。不支持就提前失败，别投过去静默不响。
  const sink = await renderer.getSinkProtocols().catch(() => [] as string[]);
  const mimeSupported = sinkSupportsMime(sink, mime);

  // 5) 组 DIDL 并投送。
  const didlTrack: DidlTrack = {
    id: track.key,
    title: track.title,
    artist: track.artist,
    album: track.album,
    cover: normalizeCoverUrl(track.cover),
    durationMs: track.durationMs,
  };

  try {
    await renderer.setAvTransportUri(playUrl, buildDidlLite(didlTrack, { url: playUrl, mime }));
    await renderer.play();
  } catch (error) {
    return {
      ok: false,
      route,
      mime,
      mimeSupported,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  return { ok: true, route, mime, mimeSupported };
}

/**
 * 读渲染器当前在放什么。
 *
 * **只对「通过 DLNA 投进来的流」有效**。用户用电视遥控器自己打开的视频不会出现在
 * 这里（`NrTracks` 保持 0）——这是 AVTransport 的协议边界，不是实现缺陷。
 */
export interface NowPlaying {
  /** 渲染器自己的传输状态。 */
  state: string;
  /**
   * `CurrentTransportStatus`。
   *
   * `OK` 表示传输层没出错。有些设备播完后会一直报 `TRANSITIONING`
   * 而实际声音在放，这时只能靠「进度是否在推进」来判断真实状态。
   */
  transportStatus: string;
  /** 当前是否有媒体载入。 */
  hasMedia: boolean;
  title: string;
  artist: string;
  album: string;
  /** `H:MM:SS`。 */
  position: string;
  duration: string;
  /** 播放进度（秒），便于界面直接算百分比。 */
  positionSeconds: number;
  durationSeconds: number;
}

/** `H:MM:SS` / `H:MM:SS.mmm` 转秒。解析不了返回 0。 */
export function hmsToSeconds(value: string): number {
  const match = /^(\d+):(\d{2}):(\d{2})/.exec(value.trim());
  if (!match) return 0;
  const [, h, m, s] = match;
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
}

export async function readNowPlaying(renderer: Renderer): Promise<NowPlaying> {
  const [transport, media, position] = await Promise.all([
    renderer.getTransportInfo(),
    renderer.getMediaInfo(),
    renderer.getPositionInfo(),
  ]);

  const parsed = media.currentUriMetadata ? trackFromDidl(media.currentUriMetadata) : null;

  return {
    state: transport.state,
    transportStatus: transport.status,
    hasMedia: media.nrTracks > 0,
    title: parsed?.title ?? '',
    artist: parsed?.artist ?? '',
    album: parsed?.album ?? '',
    position: position.relTime,
    duration: position.trackDuration,
    positionSeconds: hmsToSeconds(position.relTime),
    durationSeconds: hmsToSeconds(position.trackDuration),
  };
}
