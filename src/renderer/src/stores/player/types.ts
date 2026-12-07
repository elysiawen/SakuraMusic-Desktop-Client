import type { Platform, Quality, TrackSource, UnifiedTrack, VipShareMode } from '@/api/types';
import { QUALITY_LABEL } from '@/api/types';
import { QUALITY_ORDER } from '@/utils/track';

export type RepeatMode = 'off' | 'all' | 'one';
export type PlayMode = 'order' | 'all' | 'one' | 'shuffle';
export type RouteMode = 'auto' | 'direct' | 'proxy';

export const PLAY_QUALITIES = QUALITY_ORDER;

/** 落盘到 localStorage 的播放器现场。 */
export interface PersistedPlayerState {
  volume?: number;
  muted?: boolean;
  quality?: Quality;
  repeat?: RepeatMode;
  shuffle?: boolean;
  preferredPlatform?: Platform | null;
  proxyOnly?: Platform[];
  routeMode?: Partial<Record<Platform, RouteMode>>;
  /** 各平台借别人会员的偏好：缺省 auto。 */
  vipShareModes?: Partial<Record<Platform, VipShareMode>>;
  queue?: UnifiedTrack[];
  index?: number;
  position?: number;
  /** 当前队列来源的本地歌单 id；侧栏据此在对应歌单封面上标「正在播放」。 */
  sourcePlaylistId?: string | null;
  /** 上次的电台现场：刷新后还能接着自动续歌（服务端会话丢了会自动新建一个）。 */
  radio?: { platform: Platform; session: string; hasMore: boolean };
}

/** 正在听的电台（私人 FM / QQ 猜你喜欢）。它不是一份歌单，而是会不断往下补的流。 */
export interface RadioState {
  platform: Platform;
  /** 网关的电台会话号：服务端据此记住「已经推过哪些歌」。 */
  session: string;
  /** 正在请求下一批，挡住 timeupdate 每 250ms 一拍的并发请求。 */
  loading: boolean;
  /** 电台流是否仍激活（只有 stopRadio 会结束）；空批次不关闭电台，改用冷却重试。 */
  hasMore: boolean;
}

/**
 * 一条由「一起听」房间提供的播放地址（用的是房间里另一方的会员权益）。
 *
 * 桌面端拿到的是主进程登记过的同源 `/media/<id>`：直链与防盗链请求头都留在主进程，
 * 渲染进程既设不了请求头，CSP 也只允许同源媒体。
 */
export interface SharedStream {
  url: string;
  /** 只拿到试听片段（提供方自己也没权限）。 */
  trial?: boolean;
  /** 提供方实际拿到的档位。 */
  quality?: Quality;
}

/**
 * 共享地址的提供者。返回 `null` 表示「这首没有可用的共享地址」，退回自己的解析。
 *
 * 由 room store 注入：它持有共享地址，也知道当前平台是不是在借别人的会员。
 */
export type SharedSourceProvider = (platform: Platform, trackKey: string) => SharedStream | null;

export function isQuality(value: unknown): value is Quality {
  return typeof value === 'string' && value in QUALITY_LABEL;
}

/** 优先用偏好平台，没有就退回第一个可用源。 */
export function pickSource(track: UnifiedTrack, preferred: Platform | null): TrackSource | null {
  if (preferred) {
    const matched = track.sources.find((source) => source.platform === preferred);
    if (matched) return matched;
  }
  return track.sources[0] ?? null;
}
