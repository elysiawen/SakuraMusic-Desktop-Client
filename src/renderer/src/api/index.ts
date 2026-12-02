import { apiRequest } from './client';
import type {
  AlbumDetail,
  ArtistDetail,
  CollectionDetail,
  DiscoverFeed,
  LyricResult,
  PlaylistSummary,
  PlayResolveResult,
  Platform,
  Quality,
  RadioBatch,
  SearchResult,
  SearchType,
  UnifiedTrack,
  VipShareGrant,
  VipShareInvite,
  VipShareMode,
  VipShareOverview,
} from './types';

/** M1 需要的音乐聚合接口；与网关 `docs/API.md` 的 3.4 / 3.5 对齐。 */
export const musicApi = {
  search: (keyword: string, type: SearchType = 'song', page = 1, limit = 20, platforms?: string) =>
    apiRequest<SearchResult>('/api/search', {
      query: { keyword, type, page, limit, platforms },
    }),

  track: (platform: Platform, id: string) =>
    apiRequest<{ track: UnifiedTrack }>(`/api/track/${platform}/${encodeURIComponent(id)}`),

  lyric: (platform: Platform, id: string) =>
    apiRequest<LyricResult>(`/api/track/${platform}/${encodeURIComponent(id)}/lyric`),

  artist: (platform: Platform, id: string) =>
    apiRequest<ArtistDetail>(`/api/artist/${platform}/${encodeURIComponent(id)}`),

  album: (platform: Platform, id: string) =>
    apiRequest<AlbumDetail>(`/api/album/${platform}/${encodeURIComponent(id)}`),

  discoverFeed: (platforms?: string) =>
    apiRequest<DiscoverFeed>('/api/discover/feed', { query: { platforms } }),

  /**
   * 电台续播：`session` 为空表示新开一个电台，`exclude` 是当前队列的 track.key。
   * 上游一次给 3~5 首，网关只做去重、不再攒批，所以这里就是一小批，
   * 快听完时再要下一批。
   */
  radio: (platform: Platform, session?: string, limit = 6, exclude: string[] = []) =>
    apiRequest<RadioBatch>(`/api/radio/${platform}`, {
      query: {
        session,
        limit,
        exclude: exclude.slice(-60).join(','),
      },
    }),

  toplists: (platform: Platform) =>
    apiRequest<{ items: PlaylistSummary[] }>('/api/toplists', { query: { platform } }),

  // 集合详情是分页接口（默认 100、单页上限 200）：CollectionView 首屏只取第一页，
  // 滚动到底再按 page 取下一页，直到不足一整页；别在详情页一进页面就取全。
  toplist: (platform: Platform, id: string, page = 1, limit = 100) =>
    apiRequest<CollectionDetail>(`/api/toplist/${platform}/${encodeURIComponent(id)}`, {
      query: { page, limit },
    }),

  collection: (platform: Platform, id: string, page = 1, limit = 100) =>
    apiRequest<CollectionDetail>(`/api/collection/${platform}/${encodeURIComponent(id)}`, {
      query: { page, limit },
    }),

  /**
   * 解析播放地址。
   *
   * 主进程 BFF 会把响应里的 `direct` 换成同源的 `/media/<id>`，并额外返回
   * `media.proxy`；渲染进程只使用 `media`，不接触 CDN 地址与防盗链请求头。
   *
   * `vip` 取 `track.vip`，`shareMode` 是该平台当前的借会员偏好：两者一起交给网关，
   * 由它决定这一条地址用自己的账号还是用分享者的。`undefined` 会被 JSON 丢弃。
   */
  resolvePlay: (
    platform: Platform,
    id: string,
    quality: Quality,
    vip?: boolean,
    shareMode?: VipShareMode,
    signal?: AbortSignal,
  ) =>
    apiRequest<PlayResolveResult>('/api/play/resolve', {
      method: 'POST',
      body: { platform, id, quality, vip, shareMode },
      signal,
    }),
};

/**
 * 账号级会员共享（与「一起听」房间内的共享是两套，互不相干）。
 *
 * 生成分享码 → 好友领取后，对方播放 VIP 歌曲时可用存在服务器上的凭据取流；
 * 只共享取流权限，cookie 不出网关，对方的播放会记在供方账号上。
 */
export const vipShareApi = {
  list: () => apiRequest<VipShareOverview>('/api/vip-shares'),

  /** 生成一次性分享码；`code` 明文只在这一条响应里出现一次。 */
  createInvite: (platform: Platform) =>
    apiRequest<{ invite: VipShareInvite; code: string }>('/api/vip-shares/invites', {
      method: 'POST',
      body: { platform },
    }),

  /** 撤销自己生成、还没被领取的分享码。 */
  cancelInvite: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/vip-shares/invites/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  /** 领取分享码；成功后 `share.user` 是供方。 */
  claim: (code: string) =>
    apiRequest<{ share: VipShareGrant }>('/api/vip-shares/claim', {
      method: 'POST',
      body: { code },
    }),

  /** 停用一条共享关系：供方、受方都能调。 */
  revoke: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/vip-shares/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
};
