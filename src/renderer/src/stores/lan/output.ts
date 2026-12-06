import type { UnifiedTrack } from '@/api/types';

/**
 * 远端输出（局域网设备）的契约。
 *
 * 为什么要有这一层：`player` 是「播什么」的唯一真相，而声音从哪出来
 * 是可替换的。把远端设备抽象成这个接口后，`player` 不需要知道
 * DLNA 还是 Cast——它只管调用，协议差异留在各自 store 里。
 *
 * 加新协议时只要实现这个接口，`player` 一行都不用改。
 */
export interface RemoteOutput {
  /** 稳定标识，用于「是否还是同一台设备」的判断。 */
  readonly id: string;
  /** 给人看的名字，用于提示。 */
  readonly label: string;

  /**
   * 这个输出实际在往哪几台设备送声音。
   *
   * 单设备时就是 `[id]`；多台设备合成一个输出时是全部设备 id。
   * 卡片靠它判断「我是不是正在被这个输出使用」——
   * 不能拿 `id` 比，因为多设备输出的 `id` 是合成值。
   */
  readonly targets: readonly string[];

  /**
   * 开始播放某首曲目。
   *
   * `startSeconds` 非 0 时表示要从中途开始（切换输出时保持进度）。
   * 返回 false 表示这次推送失败，调用方应提示并考虑退回本地。
   */
  playTrack: (track: UnifiedTrack, startSeconds: number) => Promise<boolean>;

  pause: () => Promise<void>;
  resume: () => Promise<void>;
  seek: (seconds: number) => Promise<void>;

  /** 当前设备的播放状态。轮询后由 `player` 拉取，用于同步控制条。 */
  status: () => RemoteStatus | null;
  /**
   * 让设备拉一次最新状态，写进 `status()` 读的那份数据。
   *
   * 返回 false 表示这一轮没拿到有效数据（设备失联或状态没变化），
   * `player` 据此累计失败次数。
   */
  refresh: () => Promise<boolean>;

  /** 设备已经停了（自然播完或外部停止）。由 `player` 判断是否切下一首。 */
  readonly stopped: boolean;

  /**
   * 设备**断开**了（意外退出、断电、Wi-Fi 断），不是正常播完。
   *
   * 和 `stopped` 分开是必须的：
   *
   * `stopped` 的意思是「这一首放完了，去放下一首」。设备断开也满足
   * `stopped`（`phase === 'stopped'`），于是播放器会切下一首 →
   * 新会话刚建就断 → 又切下一首…… 用户看到的是「一直跳下一曲但没声音」。
   *
   * 所以断开要有独立信号：播放器看到它就**彻底退出投放**、退回本机，
   * 而不是继续往下放。
   *
   * 省略时视为 false（老实现的行为）。
   */
  readonly lost?: boolean;

  /**
   * 这台设备是否还在投放组里。
   *
   * 掉线、被用户退出、被协议层摘掉的设备返回 false。
   *
   * 为什么需要它：设备被摘掉之后，它那份状态缓存还在（`nowPlaying` 里
   * 留着最后一帧），`status()` 照样能读出 `PLAYING` 和一个不再变化的进度。
   * 多设备输出如果照着这份陈旧数据算「还有人在放」，就永远等不到切歌——
   * 表现是「一首放完就卡住」，正是要修的那个毛病。省略时视为 true。
   */
  readonly alive?: boolean;

  /** 音量 0–100。设备不支持时静默失败。 */
  setVolume: (level: number) => Promise<void>;
  /** 静音开关。与音量是两个独立维度，不能靠「把音量调到 0」代替。 */
  setMuted: (muted: boolean) => Promise<void>;
  /** 设备侧音量回读；没读到返回 null。 */
  readonly volume: number | null;
  readonly muted: boolean;

  /** 停止投放，把设备还回去。 */
  release: () => Promise<void>;
}

/** 远端设备的状态，字段刻意和本地播放器对齐，方便直接写回。 */
export interface RemoteStatus {
  playing: boolean;
  /** 秒。 */
  position: number;
  /** 秒。 */
  duration: number;
  /** 设备是否还挂着媒体（false = 已经停了）。 */
  hasMedia: boolean;
  /**
   * 设备的原始传输状态（`PLAYING` / `PAUSED_PLAYBACK` / `STOPPED` /
   * `NO_MEDIA_PRESENT` …）。
   *
   * `playing` 只有真假两态，分不出「用户按了暂停」和「设备真的停了」，
   * 而播完判定必须区分这两者——否则用户一暂停就被当成播完切下一首。
   */
  state?: string;
}
