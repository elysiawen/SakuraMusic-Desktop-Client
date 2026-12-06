import { getConfig } from '../config/store';
import { requestGatewayJson, type GatewayClientOptions } from '../bff/gateway';
import { buildDidlLite, type DidlTrack } from './dlna/didl';
import { normalizeCoverUrl } from './dlna/didl';
import { sniffAudioFormat, SNIFF_BYTES } from './dlna/mime';
import { unescapeXml } from './dlna/xml';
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
    /*
     * **只读前 `SNIFF_BYTES` 字节，然后立刻断开。**
     *
     * 不能直接 `arrayBuffer()`：CDN 或网关代理忽略 `Range` 时会回 200
     * 全量内容，`arrayBuffer()` 就把整首歌读进内存了——无损 FLAC
     * 50~100 MB，而每次 `cast()` / `resolvePlayable()` 都会走一次。
     * 后果是主进程内存尖峰 + 完整下载一遍音频，「直连零带宽」的
     * 设计前提被破坏。
     *
     * 流式读够就 `cancel()`，最多拿 SNIFF_BYTES 字节。
     */
    const reader = response.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < SNIFF_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const room = SNIFF_BYTES - total;
        const slice = value.length > room ? value.subarray(0, room) : value;
        chunks.push(slice);
        total += slice.length;
      }
    } finally {
      // 无论读够还是出错都断掉，别让连接挂着。
      void reader.cancel().catch(() => undefined);
    }
    const format = sniffAudioFormat(Buffer.concat(chunks.map((item) => Buffer.from(item))));
    return format?.mime ?? null;
  } catch {
    return null;
  }
}

/**
 * 按地址后缀猜容器。猜不出返回 null。
 *
 * 只在嗅探失败时兜底用。CDN 地址常常带查询串（`?...`）甚至重定向参数，
 * 所以先剥掉 query 和 fragment 再看扩展名。
 */
function guessMimeFromUrl(url: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return null;
  }
  const table: Array<[string, string]> = [
    ['.flac', 'audio/x-flac'],
    ['.m4a', 'audio/mp4'],
    ['.mp4', 'audio/mp4'],
    ['.aac', 'audio/aac'],
    ['.ogg', 'audio/ogg'],
    ['.opus', 'audio/ogg'],
    ['.wav', 'audio/wav'],
    ['.mp3', 'audio/mpeg'],
  ];
  for (const [ext, mime] of table) {
    if (pathname.endsWith(ext)) return mime;
  }
  return null;
}

/** 从 DIDL 里抠出标题/歌手（用于「看设备在放什么」）。 */
export function trackFromDidl(metadata: string): { title: string; artist: string; album: string } | null {
  const title = /<dc:title>([\s\S]*?)<\/dc:title>/i.exec(metadata)?.[1];
  if (title === undefined) return null;
  const artist = /<upnp:artist>([\s\S]*?)<\/upnp:artist>/i.exec(metadata)?.[1] ?? '';
  const album = /<upnp:album>([\s\S]*?)<\/upnp:album>/i.exec(metadata)?.[1] ?? '';
  /*
   * 复用 `xml.ts` 的 `unescapeXml`，不要在这里另写一份。
   *
   * 之前这里只处理 `&lt; &gt; &quot; &amp;`，漏了 `&apos;`（还有
   * `&#39;` / `&#x27;`）。而 `buildDidlLite` 用 `escapeXml` 转义时
   * 是把 `'` 转成 `&apos;` 的，转义链是：
   *
   *   DIDL 里 `It&apos;s` → SOAP 响应体 `It&amp;apos;s`
   *   → `pickTag` 的 unescapeXml 做一次 → `It&apos;s`
   *   → 这里不再处理 → **界面显示 `It&apos;s`**
   *
   * 英文歌名带单引号极常见，所以这个 bug 一眼就能看到。
   */
  return {
    title: unescapeXml(title),
    artist: unescapeXml(artist),
    album: unescapeXml(album),
  };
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
  /*
   * 嗅探失败时**按地址后缀猜，最后才退回 mp3**。
   *
   * 之前是 `sniffed ?? 'audio/mpeg'`——一律当 MP3。而 `mime.ts` 的
   * 文件头自己就写了这种猜测的危害：「渲染器按 MP3 解，解不出来
   * 直接停止播放，一声不响」。
   *
   * 后果比「不猜」更糟：`mimeSupported` 会因此判定「支持」，
   * 用户看不到任何提示，只是没声音。
   *
   * 触发嗅探失败的场景不少：CDN 忽略 Range 后回非 200、代理 302 到
   * 需要 cookie 的地址、10 秒超时。
   */
  const mime = sniffed ?? guessMimeFromUrl(url) ?? 'audio/mpeg';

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
  /*
   * **三个 action 各自独立降级，不能用 `Promise.all`。**
   *
   * 有些设备实现了 `GetTransportInfo`，但 `GetMediaInfo` 或
   * `GetPositionInfo` 会回 401/500（老电视、部分音箱只实现子集）。
   * `Promise.all` 一个失败就整体 reject，后果是一路放大：
   *
   *   1. `dlna:now-playing` 整个失败；
   *   2. `withRetry` 以为 controlURL 变了，重拉一次 description.xml；
   *   3. 仍然失败 → 渲染侧轮询 `fail()` 累加；
   *   4. 到阈值 → 设备被移出投放。
   *
   * 用户看到的是「明明在放，界面什么都不显示，几秒后设备失联」。
   *
   * 用 `allSettled` 各字段独立降级：拿不到的留默认值，
   * 能拿到多少就显示多少。
   */
  const [transportR, mediaR, positionR] = await Promise.allSettled([
    renderer.getTransportInfo(),
    renderer.getMediaInfo(),
    renderer.getPositionInfo(),
  ]);

  const transport = transportR.status === 'fulfilled' ? transportR.value : null;
  const media = mediaR.status === 'fulfilled' ? mediaR.value : null;
  const position = positionR.status === 'fulfilled' ? positionR.value : null;

  /*
   * 三个都失败才算这一轮失败——那说明设备真的不可达，
   * 交给上层计数并最终摘除。
   */
  if (!transport && !media && !position) {
    throw new Error('设备没有返回任何播放信息');
  }

  const parsed = media?.currentUriMetadata ? trackFromDidl(media.currentUriMetadata) : null;

  return {
    state: transport?.state ?? 'NO_MEDIA_PRESENT',
    transportStatus: transport?.status ?? '',
    hasMedia: (media?.nrTracks ?? 0) > 0,
    title: parsed?.title ?? '',
    artist: parsed?.artist ?? '',
    album: parsed?.album ?? '',
    position: position?.relTime ?? '00:00:00',
    duration: position?.trackDuration ?? '00:00:00',
    positionSeconds: hmsToSeconds(position?.relTime ?? ''),
    durationSeconds: hmsToSeconds(position?.trackDuration ?? ''),
  };
}
