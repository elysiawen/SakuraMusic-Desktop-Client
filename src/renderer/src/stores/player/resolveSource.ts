import { musicApi } from '@/api';
import type { Quality, TrackSource, UnifiedTrack, VipShareMode } from '@/api/types';
import type { RouteMode, SharedStream } from './types';

/**
 * 一首歌最终要用哪条地址播。
 *
 * 这件事原本埋在 `player.start()` 里，和「设 `<audio>.src`、置 playing、
 * 写各种 ref」缠在一起。抽出来的原因很实际：**投送到设备也要一条地址**，
 * 而且必须和本机播放用同一套策略 —— 离线优先、一起听共享会员、直连 / 代理
 * 偏好。让调用方各写一份的话，迟早会出现「本机能放、投送说没有音源」。
 *
 * 这个函数是**纯查询**：只发一个 `resolvePlay` 请求，不碰元素、不改任何
 * 播放状态。要不要真的播、怎么播，由调用方决定。
 */

/** 解析结果。字段与 `start()` 里那几个 ref 一一对应。 */
export interface PlaybackSource {
  /** 要设给 `<audio>`（或交给编码管线）的地址。 */
  url: string;
  /** 实际拿到的档位：与请求的不同就说明平台降级了。 */
  actualQuality: Quality;
  /** 只拿到试听片段。 */
  trial: boolean;
  /** 走的是直连 CDN，不是网关代理。 */
  direct: boolean;
  /** 走的是「一起听」房间里对方会员解析出来的地址。 */
  shared: boolean;
  /** 这一条用的是谁分享的会员；null = 自己的账号。 */
  sharedBy: { userId: string; name: string } | null;
  /**
   * 这条地址播不出来时可以先试的另一条。
   *
   * 两种情况各有一条：直连失败退回代理、共享地址失败退回自己解析的那条。
   * 由调用方在 `<audio>` 报错且 `readyState === 0` 时消费。
   */
  fallback: string | null;
  /** 读的是已下载到本地的文件（不经过网络）。 */
  offline: boolean;
}

export interface ResolveSourceInput {
  track: UnifiedTrack;
  /** 这首歌挑中的那个平台来源（`pickSource` 的结果）。 */
  source: TrackSource;
  /** 请求的档位。 */
  quality: Quality;
  /** 该平台借别人会员的偏好。 */
  vipShareMode: VipShareMode;
  /** 该平台的取流路由偏好。 */
  routeMode: RouteMode;
  /** 该平台是否强制走代理。 */
  proxyOnly: boolean;
  /**
   * 「一起听」房间能提供的共享地址；没有就传 null。
   *
   * 有它时，自己的 `resolvePlay` 失败**不算失败** —— 共享地址还能用，
   * 只是少了一条回落。
   */
  shared: SharedStream | null;
  /** 已下载到本地时的本地流地址；没下载传 null。 */
  offlineUrl: string | null;
  /** 已下载文件的实际档位。 */
  offlineQuality?: Quality;
  signal?: AbortSignal;
}

export async function resolvePlaybackSource(input: ResolveSourceInput): Promise<PlaybackSource> {
  const { track, source, shared } = input;

  /*
   * 1. 已下载到本地就直接放本地文件：断网也能听，也省掉一次取流解析。
   *    走 `/offline/stream/<key>` 而不是 `file://`，这样进度条拖动、Range
   *    都由主进程处理。
   */
  if (input.offlineUrl) {
    return {
      url: input.offlineUrl,
      actualQuality: input.offlineQuality ?? input.quality,
      trial: false,
      direct: false,
      shared: false,
      sharedBy: null,
      fallback: null,
      offline: true,
    };
  }

  /*
   * 2. 一起听会员共享：房间可能已经拿到一条「用对方会员解析出来的」同源
   *    地址。有就优先用它（否则没会员的一方永远只能听试听），同时仍然解析
   *    一次自己的地址，作为共享地址失败时的回落。
   */
  const resolved = await musicApi
    .resolvePlay(
      source.platform,
      source.id,
      input.quality,
      track.vip,
      input.vipShareMode,
      input.signal,
    )
    .catch((cause: unknown) => {
      // 有共享地址兜着，自己这边解析失败不算失败。
      if (shared) return null;
      throw cause;
    });

  if (shared) {
    const ownMedia = resolved?.media ?? (resolved?.url ? { proxy: resolved.url } : null);
    return {
      url: shared.url,
      actualQuality: shared.quality ?? resolved?.actualQuality ?? input.quality,
      trial: shared.trial === true,
      direct: false,
      shared: true,
      // 共享地址是对方会员解析出来的，这里不标「谁分享的」——
      // 那个字段说的是**账号级**共享，两套机制不混。
      sharedBy: null,
      fallback: ownMedia?.direct ?? ownMedia?.proxy ?? null,
      offline: false,
    };
  }

  // 3. 自己的账号解析。
  if (!resolved) throw new Error('该歌曲没有可用的播放地址');

  const media = resolved.media ?? { proxy: resolved.url };
  if (!media.proxy && !media.direct) throw new Error('该歌曲没有可用的播放地址');

  /*
   * 直连优先：不占服务器上行。但「强制代理」的平台（防盗链严、或用户手动
   * 设成 proxy）一律走代理。
   */
  const preferDirect = input.routeMode !== 'proxy' && !input.proxyOnly;
  const chosen = preferDirect && media.direct ? media.direct : media.proxy;
  if (!chosen) throw new Error('该歌曲没有可用的播放地址');

  return {
    url: chosen,
    actualQuality: resolved.actualQuality ?? input.quality,
    trial: resolved.trial,
    direct: Boolean(media.direct && chosen === media.direct),
    shared: false,
    sharedBy: resolved.sharedBy ?? null,
    // 只有 auto 模式下直连才留退路：用户明确选了 direct 就说明他想直连，
    // 悄悄退回代理等于没听他的话。
    fallback: input.routeMode === 'auto' && media.direct ? (media.proxy ?? null) : null,
    offline: false,
  };
}
