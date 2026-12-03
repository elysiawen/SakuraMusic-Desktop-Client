/**
 * 主进程与渲染进程之间的契约。
 *
 * 这里只放「跨进程传输」的类型，不放业务实体：业务实体在 renderer/api/types.ts。
 */

import type { CacheKind, CacheStats } from './cache';

/** 窗口普通状态下的位置与尺寸（DIP）；null 表示还没记录过。 */
export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 桌面歌词的逐字显示模式：
 * - `reveal`：没唱到的字完全透明，唱到才出现；
 * - `dim`：整句先用半透明歌词色垫底，唱到的字点亮。
 */
export type LyricWordMode = 'reveal' | 'dim';

export interface DesktopConfig {
  /** 网关根地址，形如 `http://127.0.0.1:8787`；首次启动为空。 */
  baseUrl: string;
  /** 允许不受信任的 TLS 证书（自签名）。按服务器显式开启。 */
  allowInvalidCert: boolean;
  /** 本机设备标识，持久化后不变。 */
  deviceId: string;
  /** 设备展示名，默认「主机名 · 平台」。 */
  deviceName: string;
  /** 关闭主窗口时是否收进托盘；关闭后关窗即退出。 */
  closeToTray: boolean;
  /** 音频流缓存上限（MB）；0 表示不缓存，-1 表示不限。 */
  audioCacheMb: number;
  /** 封面缓存上限（MB）；0 表示不缓存，-1 表示不限。 */
  coverCacheMb: number;
  /** 歌词缓存保留天数；-1 表示永久。 */
  lyricCacheDays: number;
  /** 歌曲/专辑/歌手信息保留天数；-1 表示永久。 */
  metaCacheDays: number;
  /** 离线下载目录。 */
  downloadDir: string;
  /** 桌面歌词总开关。 */
  desktopLyric: boolean;
  /** 锁定后鼠标穿透，不再遮挡操作。 */
  lyricLocked: boolean;
  /** 桌面歌词字号（px）。 */
  lyricFontSize: number;
  /** 桌面歌词主色，形如 #ffffff；跟随主题时不生效。 */
  lyricColor: string;
  /** 歌词颜色是否跟随当前主题配色。 */
  lyricFollowTheme: boolean;
  /** 桌面歌词文字不透明度（0.2~1）。 */
  lyricOpacity: number;
  /** 逐字显示模式：显现 / 半透明垫底。 */
  lyricWordMode: LyricWordMode;
  /** 有翻译时是否显示译文行。 */
  lyricShowTrans: boolean;
  /** 是否双行显示：当前句 + 下一句。 */
  lyricTwoLine: boolean;
  /** 歌词窗口位置；null 表示用默认（底部居中）。 */
  lyricX: number | null;
  lyricY: number | null;
  /** 主窗口上次的位置与尺寸；null 表示用默认（1440×900 居中）。 */
  mainWindowBounds: WindowBounds | null;
  /** 上次退出时主窗口是否最大化。 */
  mainWindowMaximized: boolean;
  /** 弹出式播放窗口上次的位置与尺寸；null 表示用默认（1280×800 居中）。 */
  nowPlayingBounds: WindowBounds | null;
  /** Windows 任务栏预览：自绘封面卡片 + 缩略图控制按钮。其它平台忽略。 */
  taskbarPreview: boolean;
}

export interface HealthPayload {
  ok: boolean;
  time: string;
  upstreams: {
    netease: string;
    qq: string;
  };
}

export interface ServerCertificateInfo {
  subject: string;
  issuer: string;
  fingerprint256: string;
  validFrom: string;
  validTo: string;
}

export type ProbeErrorCode =
  | 'invalid_url'
  | 'network'
  | 'certificate'
  | 'timeout'
  | 'http'
  | 'not_sakura';

export interface ServerProbeResult {
  ok: boolean;
  baseUrl?: string;
  status?: number;
  health?: HealthPayload;
  error?: string;
  code?: ProbeErrorCode;
  certificate?: ServerCertificateInfo;
}

export interface AppInfo {
  version: string;
  platform: string;
  arch: string;
  electron: string;
  node: string;
}

export interface SaveServerInput {
  baseUrl: string;
  allowInvalidCert: boolean;
}

/**
 * 桌面偏好的可改字段；服务器地址走 `saveServer`，不在这里。
 * 窗口几何由主进程自己记录，不开放给渲染端。
 */
export interface DesktopConfigPatch {
  deviceName?: string;
  closeToTray?: boolean;
  audioCacheMb?: number;
  coverCacheMb?: number;
  lyricCacheDays?: number;
  metaCacheDays?: number;
  downloadDir?: string;
  desktopLyric?: boolean;
  lyricLocked?: boolean;
  lyricFontSize?: number;
  lyricColor?: string;
  lyricFollowTheme?: boolean;
  lyricOpacity?: number;
  lyricWordMode?: LyricWordMode;
  lyricShowTrans?: boolean;
  lyricTwoLine?: boolean;
  taskbarPreview?: boolean;
}

/** 桌面歌词的一个字（逐字歌词才有）。 */
export interface DesktopLyricWord {
  text: string;
  /** 起止时间（秒）。 */
  start: number;
  end: number;
}

/** 桌面歌词的一行（与渲染端的 LyricLine 同构，避免跨进程引用业务类型）。 */
export interface DesktopLyricLine {
  time: number;
  text: string;
  trans?: string;
  /** 逐字歌词才有；按行 LRC 模式下为 undefined。 */
  words?: DesktopLyricWord[];
  /** 本行结束时间（秒），逐字歌词才有。 */
  end?: number;
}

/**
 * 主窗口推给桌面歌词窗口的一帧播放快照。
 * 歌词窗口拿到后本地自走：position + (Date.now() - sentAt)。
 */
export interface DesktopLyricState {
  trackKey: string | null;
  title: string;
  artist: string;
  playing: boolean;
  /** 播放位置（秒），对应 sentAt 那一刻。 */
  position: number;
  /** 主窗口发出快照的 Date.now()。 */
  sentAt: number;
  /** 当前主题主色（形如 #5b8cff）：歌词「跟随主题」时用它上色。 */
  themeColor: string;
  lines: DesktopLyricLine[];
}

/** 锁定态「解锁歌词」按钮在歌词窗口内的矩形（CSS px，相对窗口左上角）。 */
export interface LyricUnlockArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LyricApi {
  /** 主窗口 → 主进程：推一帧快照（send，不等回执）。 */
  pushState: (state: DesktopLyricState) => void;
  /** 歌词窗口启动时拉最近一次快照。 */
  getState: () => Promise<DesktopLyricState | null>;
  /** 订阅快照；返回取消订阅函数。 */
  onState: (callback: (state: DesktopLyricState) => void) => () => void;
  /**
   * 鼠标是否停在歌词窗口上（主进程按光标屏幕坐标判定）。
   *
   * 不用 DOM 的 mouseenter：拖动由渲染端接管指针事件，锁定后窗口也收不到
   * 指针事件，hover 会卡住。
   */
  onHover: (callback: (hovered: boolean) => void) => () => void;
  /** 配置变化广播（两个窗口都会收到）；返回取消订阅函数。 */
  onPrefs: (callback: (config: DesktopConfig) => void) => () => void;
  /** 拖动歌词窗口：按下左键记录起点，移动上报位移，松开结束。 */
  startDrag: () => void;
  dragMove: (delta: { dx: number; dy: number }) => void;
  endDrag: () => void;
  /**
   * 锁定时上报「解锁」按钮的实际矩形；null = 按钮不可见。
   * 主进程只在光标位于这块区域时临时关闭鼠标穿透，其余地方保持穿透。
   */
  setUnlockArea: (rect: LyricUnlockArea | null) => void;
}

/** 缩略图工具栏按钮的三种命令。 */
export type TaskbarPreviewCommand = 'prev' | 'play' | 'next';

/**
 * 渲染端画好的任务栏预览素材。
 *
 * 卡片像素是 bottom-up 的 BGRA、alpha 已预乘，尺寸固定 320x200；主进程按 DWM
 * 当时给的最大尺寸缩放后写进 DIB。按钮图标是 32x32 PNG 的 base64（不含 data: 头）。
 */
export interface TaskbarPreviewImage {
  width: number;
  height: number;
  pixels: Uint8Array;
  icons: {
    prev: string;
    play: string;
    pause: string;
    next: string;
  };
  playing: boolean;
  tooltip: string;
}

export interface TaskbarPreviewApi {
  /** 主窗口 → 主进程：更新卡片、按钮图标与播放状态。 */
  push: (image: TaskbarPreviewImage) => void;
  /** 订阅缩略图工具栏按钮点击；返回取消订阅函数。 */
  onCommand: (callback: (command: TaskbarPreviewCommand) => void) => () => void;
  /** 真机链路诊断：渲染端回报命令接收与执行结果（临时）。 */
  ack: (line: string) => void;
}

export interface WindowControlsApi {
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<boolean>;
  close: () => Promise<void>;
  isMaximized: () => Promise<boolean>;
  /** 返回取消订阅函数。 */
  onMaximizedChange: (callback: (maximized: boolean) => void) => () => void;
}

export type AudioCacheState = 'full' | null;

export interface CacheApi {
  /** 读取四类缓存的占用与条目数。 */
  stats: () => Promise<CacheStats>;
  /** 清理某一类；不传 kind 时清理全部缓存。 */
  clear: (kind?: CacheKind) => Promise<CacheStats>;
  /** 查某首音频的本地缓存状态（磁盘实查，无副作用）。 */
  audioCheck: (key: string) => Promise<AudioCacheState>;
}

/**
 * 弹出式播放窗口发给主窗口的播放命令。
 *
 * 弹出窗口自己不持有音频，所有播放动作都转发给主窗口的播放器执行。
 */
export type NowPlayingCommand =
  | { type: 'toggle' }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'next' }
  | { type: 'prev' }
  | { type: 'seek'; seconds: number }
  | { type: 'setVolume'; value: number }
  | { type: 'toggleMute' }
  | { type: 'cycleMode' }
  /** 换音质档位；档位值是业务枚举（Quality），跨进程按字符串传。 */
  | { type: 'setQuality'; quality: string }
  | { type: 'setNowPlayingMode'; mode: string }
  /** 队列面板的三个操作（播放列表在弹出窗口里也保留）。 */
  | { type: 'playAt'; index: number }
  | { type: 'removeFromQueueAt'; index: number }
  | { type: 'clearQueue' }
  /** 「缩回播放器」：弹出模式结束，播放页回到主程序的覆盖层里。 */
  | { type: 'popIn' }
  /** 弹出窗口里点歌手/专辑链接：页面回主窗口开（弹出窗口随之收起）。 */
  | { type: 'navigate'; path: string };

/**
 * 「弹出式播放窗口」的窗口间通道。
 *
 * 独立播放窗口与主窗口共用同一套播放页组件，但只有一个窗口真正持有
 * 音频：主窗口推快照（state），弹出窗口发命令（command）。
 * 快照载荷是渲染端业务对象（含歌曲与逐字歌词），与 DesktopLyricState
 * 同理不在这里复刻形状，统一走 unknown、由两端自行收窄。
 */
export interface NowPlayingApi {
  /**
   * 打开（或唤起）独立播放窗口；只能有一个，主程序内不再叠覆盖层。
   * `dark` 让新窗口的底色匹配当前播放页样式，避免弹出瞬间闪白
   * （雾笺/绘光/沉浸都是夜色场景）。
   */
  open: (dark?: boolean) => Promise<void>;
  /** 独立播放窗口当前是否开着。 */
  isOpen: () => Promise<boolean>;
  /** 把已开着的独立播放窗口叫到最前（不新建；封面点击用）。 */
  focus: () => Promise<void>;
  /** 弹出窗口内点关闭时调用：直接关掉独立窗口。 */
  closeWindow: () => Promise<void>;
  /** 主窗口 → 弹出窗口：推播放快照。 */
  pushState: (state: unknown) => void;
  /** 弹出窗口挂载后拉取最近一次快照（加载晚于主窗口推送时也不丢）。 */
  getState: () => Promise<unknown>;
  /** 弹出窗口订阅后续快照。 */
  onState: (callback: (state: unknown) => void) => () => void;
  /** 弹出窗口 → 主窗口：发播放命令。 */
  sendCommand: (command: NowPlayingCommand) => void;
  /** 主窗口订阅弹出窗口发来的播放命令。 */
  onCommand: (callback: (command: NowPlayingCommand) => void) => () => void;
  /** 主窗口订阅「独立窗口开/关」，用来决定要不要持续推快照。 */
  onOpenChange: (callback: (open: boolean) => void) => () => void;
}

/** 托盘菜单展示的播放模式（与渲染进程 PlayMode 同构，避免跨进程引用业务类型）。 */
export type TrayPlayMode = 'order' | 'all' | 'one' | 'shuffle';

/**
 * 自绘托盘菜单的一份播放快照。
 *
 * 托盘菜单是独立窗口，拿不到渲染进程的 Pinia；主窗口把需要的字段拼成
 * 小快照推过来，菜单只负责显示与发命令。
 */
export interface TrayMenuState {
  title: string;
  artist: string;
  hasTrack: boolean;
  playing: boolean;
  liked: boolean;
  /** 当前播放模式，菜单据此切换图标与提示文案。 */
  mode: TrayPlayMode;
  volume: number;
  muted: boolean;
}

/**
 * 自绘托盘菜单发回的动作。
 *
 * 播放/收藏类由主窗口执行；桌面歌词开关与退出由主进程直接处理，
 * 不依赖主窗口是否存在。
 */
export type TrayCommand =
  | { type: 'prev' }
  | { type: 'toggle' }
  | { type: 'next' }
  | { type: 'toggleLike' }
  | { type: 'cycleMode' }
  | { type: 'setVolume'; value: number }
  | { type: 'toggleMute' }
  | { type: 'toggleDesktopLyric' }
  | { type: 'toggleLyricLocked' }
  | { type: 'openSettings' }
  | { type: 'switchAccount' }
  | { type: 'quit' }
  | { type: 'hide' };

/** 菜单窗口向主进程上报的实际内容尺寸（含阴影留白，DIP），主进程据此定大小与位置。 */
export interface TrayMenuWindowSize {
  width: number;
  height: number;
}

export interface TrayApi {
  /** 主窗口 → 托盘菜单：推播放快照。 */
  pushState: (state: TrayMenuState) => void;
  /** 菜单挂载后拉最近一帧（加载晚于首次推送时也不丢）。 */
  getState: () => Promise<TrayMenuState | null>;
  /** 菜单订阅后续快照。 */
  onState: (callback: (state: TrayMenuState) => void) => () => void;
  /** 菜单挂载后上报卡片实际尺寸，主进程据此把窗口收缩到刚好包住卡片并定位。 */
  reportSize: (size: TrayMenuWindowSize) => Promise<void>;
  /** 菜单 → 主进程：发动作。 */
  sendCommand: (command: TrayCommand) => void;
  /** 主窗口订阅需要渲染进程执行的动作（播放、收藏、跳转、切账号）。 */
  onCommand: (callback: (command: TrayCommand) => void) => () => void;
  /** 收起菜单（Esc）。 */
  hide: () => void;
}

export interface DesktopApi {
  /** `darwin` / `win32` / `linux`，用于标题栏与快捷键差异。 */
  platform: string;
  getConfig: () => Promise<DesktopConfig>;
  saveServer: (input: SaveServerInput) => Promise<DesktopConfig>;
  clearServer: () => Promise<DesktopConfig>;
  testServer: (input: SaveServerInput) => Promise<ServerProbeResult>;
  clearSession: () => Promise<{ ok: boolean }>;
  updateConfig: (patch: DesktopConfigPatch) => Promise<DesktopConfig>;
  chooseDirectory: () => Promise<string | null>;
  getAppInfo: () => Promise<AppInfo>;
  openExternal: (url: string) => Promise<void>;
  showItemInFolder: (path: string) => Promise<void>;
  windowControls: WindowControlsApi;
  cache: CacheApi;
  lyric: LyricApi;
  /** 弹出式播放窗口（独立播放窗口）的窗口间通道。 */
  nowPlaying: NowPlayingApi;
  taskbarPreview: TaskbarPreviewApi;
  /** 自绘托盘菜单的窗口间通道。 */
  tray: TrayApi;
}
