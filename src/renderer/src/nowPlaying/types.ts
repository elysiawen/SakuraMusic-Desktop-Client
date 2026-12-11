import type { LyricResult, Platform, Quality, UnifiedTrack } from '@/api/types';
import type { RoomMember } from '@/api/rooms';
import type { PlayMode, RepeatMode } from '@/stores/player';

/**
 * 房间镜像：弹出窗口里「一起听」相关的全部状态。
 *
 * 播放页组件在座位上时把「是否在播」「循环模式」都指向房间而不是本地播放器
 * （见 `useTrack`），所以这两项也必须镜像过来，否则弹窗里的播放/暂停图标
 * 和模式图标会停在默认值上。
 */
export interface NowPlayingRoomSnapshot {
  code: string | null;
  members: RoomMember[];
  /** 本机是否只是旁观（决定徽标显不显示「一起听」）。 */
  spectating: boolean;
  /** 房间当前是否在播：播放/暂停按钮的图标看它。 */
  playing: boolean;
  /** 房间的循环模式：单曲 / 列表 / 顺序 / 随机，模式按钮的图标看它。 */
  mode: PlayMode;
  /** 已经推演到快照时刻的秒数：弹出窗口不重复做服务端时钟推算。 */
  togetherSeconds: number;
  togetherSessionSeconds: number;
}

/**
 * 输出状态镜像：顶栏那颗「正在发生的事」胶囊要的字段。
 *
 * 弹出窗口是独立渲染进程，拿不到主窗口的 `player.remote` 和 `devices` store，
 * 所以主窗口算好之后推过来。这里只放能序列化的结果，不放 store 对象本身。
 */
export interface NowPlayingOutputSnapshot {
  /**
   * 正在投送的设备（id + 显示名 + 投送方式）。空数组 = 没在投送。
   *
   * `mode` 是**必须带**的：胶囊要把「跟随本机播放」和「单次投送一首」
   * 分开显示（文案、下拉分组、断开语义都不同），弹窗那边只看得到这份
   * 快照，不带给它就只能当成跟随，单次投送在弹窗里会显示成错的语义。
   */
  cast: {
    id: string;
    label: string;
    /** `follow` = 设备跟着本机放；`single` = 只放投过来的那一首。 */
    mode: 'follow' | 'single';
    /** 协议名（`DLNA` / `妙播`），做下拉副标题。 */
    source?: string;
    /** 单次投送时设备正在放的那一首。 */
    title?: string;
  }[];

  /**
   * 本机正在跟随的设备 id（`null` = 没在跟随）。
   *
   * 只给 id 和名字：弹出窗口不需要自己判断跟随链，主窗口已经解析过了。
   */
  following: { id: string; label: string } | null;
  /** 正在跟随本机的设备。 */
  followers: { id: string; label: string }[];
  /**
   * 等我点头的会员借用请求。
   *
   * 必须由主窗口算好再推：`room.entitlementRequestsForMe` 依赖 `myUserId`，
   * 而那是从 `members` 里 `mine` / `me` 推出来的——那两个标记是服务端
   * **按收件方**填的，只有主窗口那份准确，弹窗里算不出来。
   */
  shareRequests: {
    platform: 'netease' | 'qq';
    targetUserId: string;
    requestedBy: string;
    /** 请求发起时刻（毫秒）。 */
    at: number;
  }[];
}

/**
 * 主窗口 → 弹出式播放窗口的播放快照。
 *
 * 只含 JSON 可序列化字段；跨进程走 unknown 传递（见 @shared/ipc 的
 * NowPlayingApi），两端各自用这个形状收窄。
 */
export interface NowPlayingSnapshot {
  /** 整条队列与指针：弹出窗口的播放列表面板要能看、能点、能删。 */
  queue: UnifiedTrack[];
  index: number;
  /** activeSource 是 pickSource 的确定性结果，镜像 preferredPlatform 即可复现。 */
  preferredPlatform: Platform | null;
  lyric: LyricResult;
  lyricLoading: boolean;
  loading: boolean;
  playing: boolean;
  /** 快照时刻的播放位置；弹出窗口用本地时钟插值出逐帧进度。 */
  time: number;
  duration: number;
  mode: PlayMode;
  repeat: RepeatMode;
  shuffle: boolean;
  volume: number;
  muted: boolean;
  quality: Quality;
  actualQuality: Quality | null;
  usingDirect: boolean;
  usingShared: boolean;
  audioCache: 'full' | null;
  /** 当前播放页样式 id，弹出窗口内换样式要同步回主窗口。 */
  nowPlayingMode: string;
  /** 一起听房间：徽标与悬浮窗（两人对置、本次/累计时长）都从这份镜像取。 */
  room: NowPlayingRoomSnapshot;
  /** 投送 / 跟随：顶栏状态胶囊用。 */
  output: NowPlayingOutputSnapshot;
}
