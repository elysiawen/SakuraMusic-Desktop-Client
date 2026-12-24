/**
 * 主进程与渲染进程之间的契约。
 *
 * 这里只放「跨进程传输」的类型，不放业务实体：业务实体在 renderer/api/types.ts。
 */

import type { CacheKind, CacheStats } from './cache';
import type { OverlayConfig } from './overlay';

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
  /**
   * 局域网投放总闸（派生值，不可写）。
   *
   * 不是独立开关：由下面的协议开关聚合而来，任一协议开启即为 true。
   * 主进程用它做一次统一判断，设置页不暴露它。
   */
  lanEnabled: boolean;
  /**
   * DLNA / UPnP 子协议开关。
   *
   * 与其他协议并列，互不影响。
   */
  dlnaEnabled: boolean;
  /**
   * 小米妙播子协议开关。
   *
   * 本机 WebCodecs 编码 AAC-LC 主动推流到设备。
   * 关闭后不再扫描 8899 端口，已投放的会停止。
   */
  miplayEnabled: boolean;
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
  /** OBS 叠加层：开启后在本机 127.0.0.1 提供叠加页面供 OBS 浏览器源使用。 */
  obsOverlay: boolean;
  /** OBS 叠加层监听端口（1025–65535）。 */
  obsOverlayPort: number;
  /** OBS 叠加层外观配置（由浏览器自定义页维护，设置页只保留开关与端口）。 */
  obsOverlayConfig: OverlayConfig;
  /**
   * 自定义背景图文件名（不含目录，存在 userData/wallpapers 下）。
   *
   * null 表示用纯色底。存文件名而不是绝对路径：目录由主进程决定，
   * 渲染端只负责拼成 `sakura://app/wallpaper/<file>` 交给协议层。
   */
  wallpaperFile: string | null;
  /** 背景图模糊半径（px）；0 = 不模糊。 */
  wallpaperBlur: number;
  /** 背景图不透明度（0.1~1）。调低等于让底色透出来。 */
  wallpaperOpacity: number;
  /**
   * 遮罩强度（0~1）：背景图上叠一层底色，压住画面保证前景文字可读。
   *
   * 0 表示完全不遮，图片原样铺满——好看但深色主题下字会糊，
   * 所以默认给一个中间值而不是 0。
   */
  wallpaperDim: number;
  /**
   * 侧边栏模糊（px）。
   *
   * null 表示用主题默认值（浅色 22 / 深色 28）。调过之后只影响侧边栏自己，
   * 播放条与浮层不受影响。
   */
  sidebarBlur: number | null;
  /**
   * 侧边栏底色不透明度（0~1）。
   *
   * null 表示用默认：没背景图时 1（实心），有背景图时 0.62（透出图片）。
   * 这个「默认随背景图变」的行为很重要——新装用户没有背景图时，
   * 侧边栏就该是原来的实心浅灰。
   */
  sidebarOpacity: number | null;
  /**
   * 播放条模糊（px）。null 表示用主题默认值。
   */
  playerBarBlur: number | null;
  /**
   * 播放条底色不透明度（0.3~1）。
   *
   * 默认 0.84。调低会让底下的内容（尤其自定义背景图）透上来。
   */
  playerBarOpacity: number;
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
  dlnaEnabled?: boolean;
  miplayEnabled?: boolean;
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
  obsOverlay?: boolean;
  obsOverlayPort?: number;
  wallpaperFile?: string | null;
  wallpaperBlur?: number;
  wallpaperOpacity?: number;
  wallpaperDim?: number;
  sidebarBlur?: number | null;
  sidebarOpacity?: number | null;
  playerBarBlur?: number | null;
  playerBarOpacity?: number;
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
  /** 拖动歌词窗口：按下左键记录起点，移动时上报 CSS 像素位移，松开结束。 */
  startDrag: () => void;
  dragMove: (dx: number, dy: number) => void;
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
}export type AudioCacheState = 'full' | null;

/**
 * DLNA 投放。
 *
 * 全部在客户端侧完成：SSDP 是本地链路组播（`239.255.255.250`），跨不了公网，
 * 所以网关（VPS）发不了、也发现不了。音频则直接由渲染器去 CDN 取，
 * 服务器只经手一次几百字节的 `play/resolve`。
 */

/** 局域网里发现到的一台可投放设备。 */
export interface DlnaRenderer {
  /** 稳定身份（设备的 UDN/USN），换 IP 也不变。 */
  id: string;
  /** 设备自己报的名字，例如「客厅的电视」。 */
  name: string;
  model: string;
  manufacturer: string;
  /** 当前 IP，可能随 DHCP 变。 */
  address: string;
  /** 设备描述文档地址。 */
  location: string;
}

/** 投送用的曲目描述。渲染端从自己的队列里取，主进程不碰凭据。 */
export interface DlnaTrackInput {
  key: string;
  title: string;
  /** 已拼好的歌手串（多歌手用 ` / `）。 */
  artist: string;
  album: string;
  cover: string | null;
  durationMs: number;
  platform: string;
  /** 平台内 id。 */
  id: string;
}

export interface DlnaCastResult {
  ok: boolean;
  /** `direct` = 音频由渲染器直接去 CDN 拉（服务器零带宽）。 */
  route: 'direct' | 'proxy';
  /** 实际投送用的 MIME（按文件头嗅探得出，不信上游）。 */
  mime: string;
  /**
   * 渲染器是否声明支持这个 MIME。
   * `false` 时仍会尝试投送——声明列表可能不全，但界面该给个提示。
   */
  mimeSupported: boolean;
  error?: string;
}

/**
 * 渲染器当前在放什么。
 *
 * **只反映通过 DLNA 投进来的流**：用户用电视遥控器自己打开的视频不会出现在这里
 * （`hasMedia` 保持 false）。这是 AVTransport 的协议边界。
 */
export interface DlnaNowPlaying {
  /** `PLAYING` / `PAUSED_PLAYBACK` / `STOPPED` / `TRANSITIONING` / `NO_MEDIA_PRESENT`。 */
  state: string;
  /**
   * 传输层状态，`OK` 表示没出错。
   *
   * 有些设备播完后会一直停在 `TRANSITIONING`，光看 `state` 会误判成
   * 「缓冲中」。真实状态要结合进度是否推进来判断。
   */
  transportStatus: string;
  hasMedia: boolean;
  title: string;
  artist: string;
  album: string;
  /** `H:MM:SS`。 */
  position: string;
  duration: string;
  positionSeconds: number;
  durationSeconds: number;
}

/**
 * 渲染器音量。
 *
 * `volume` / `mute` 为 `null` 表示**没读到**，与 `0`（真的静音）/ `false`（未静音）
 * 必须分开：把 0 当成读取失败再「重置成默认音量」会让用户被突然放大的声音吓到。
 */
export interface DlnaVolume {
  volume: number | null;
  mute: boolean | null;
}

export interface DlnaApi {
  /** 扫描局域网。`timeoutMs` 缺省 3000。 */
  discover: (timeoutMs?: number) => Promise<DlnaRenderer[]>;
  /** 取最近一次扫描的结果，不重新发组播。 */
  known: () => Promise<DlnaRenderer[]>;
  /**
   * 订阅「扫到一台设备」。
   *
   * SSDP 应答几十毫秒就到，但每台还要拉 `description.xml` 才知道名字。
   * 之前等全部拉完才返回，慢设备把整批拖到几秒后。现在谁先就绪谁先推，
   * 界面增量展示。
   *
   * 同一台设备可能被推多次，调用方按 `id` 合并即可。
   *
   * 返回取消订阅函数。
   */
  onRendererFound: (callback: (renderer: DlnaRenderer) => void) => () => void;
  /**
   * 监听失败的原因；正常时为空串。
   *
   * 用来区分「局域网里没有设备」和「SSDP 根本没跑起来」——
   * 后者是协议层失败，用户需要知道该去关哪个服务。
   */
  listenError: () => Promise<string>;
  /** 手填地址接入（SSDP 被过滤 / 跨网段时的兜底）。 */
  addByLocation: (location: string) => Promise<DlnaRenderer>;
  /** 本机局域网地址，用于提示当前在哪个网段。 */
  localAddresses: () => Promise<Array<{ address: string; iface: string }>>;
  /** 投一首歌过去。 */
  cast: (rendererId: string, track: DlnaTrackInput, quality?: string) => Promise<DlnaCastResult>;
  /** 读当前在放什么。 */
  nowPlaying: (rendererId: string) => Promise<DlnaNowPlaying>;
  /** 只读音量，不改。 */
  getVolume: (rendererId: string) => Promise<DlnaVolume>;
  /** 设音量（0–100）。 */
  setVolume: (rendererId: string, volume: number) => Promise<DlnaVolume>;
  /** 静音开关。与音量是两个独立维度。 */
  setMute: (rendererId: string, mute: boolean) => Promise<DlnaVolume>;
  play: (rendererId: string) => Promise<void>;
  pause: (rendererId: string) => Promise<void>;
  stop: (rendererId: string) => Promise<void>;
  /** `target` 形如 `00:01:30`。 */
  seek: (rendererId: string, target: string) => Promise<void>;
}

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
  /**
   * 断开投送 / 跟随。
   *
   * 弹出窗口是独立渲染进程，`player.remote` 和 `devices` store 都在主窗口，
   * 自己断不了，只能把意图发回去。`target` 为空表示全部断开。
   */
  | { type: 'detachOutput'; target?: { kind: 'cast' | 'follower' | 'following'; id: string } }
  /**
   * 回应会员借用请求。
   *
   * 弹窗里点「同意 / 拒绝」时发回主窗口——房间的接口调用必须在主窗口做，
   * 那里才有完整的 room store 和连接。
   */
  | { type: 'ackShare'; platform: 'netease' | 'qq'; accept: boolean }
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

/**
 * OBS 叠加层的播放快照。
 *
 * 叠加页面拿到后按 `position + (Date.now() - sentAt)` 本地外推进度，
 * 所以只在切歌、播放状态变化、seek、漂移超阈值时推。
 */
export interface OverlayState {
  hasTrack: boolean;
  title: string;
  artist: string;
  album: string;
  /** 原始封面地址（仅 http/https）；null 表示无封面。 */
  cover: string | null;
  playing: boolean;
  /** 快照发出时的播放位置（秒）。 */
  position: number;
  /** 曲目总时长（秒）；0 表示未知。 */
  duration: number;
  /** 快照发出的时间戳（Date.now()）。 */
  sentAt: number;
  /** 主题主色，形如 #5b8cff。 */
  themeColor: string;
}

export interface OverlayStatus {
  running: boolean;
  port: number;
  /** 可直接填进 OBS 浏览器源的地址。 */
  url: string;
  error?: string;
}

export interface OverlayApi {
  /** 主窗口 → 主进程：推一帧播放快照。 */
  pushState: (state: OverlayState) => void;
  /** 当前叠加层服务状态（是否在监听、端口、地址）。 */
  status: () => Promise<OverlayStatus>;
}

/** 选背景图的结果：成功时带上新配置，失败时只有原因（配置原样返回）。 */
export interface WallpaperChooseResult {
  config: DesktopConfig;
  error?: string;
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
  /** 选一张自定义背景图；用户取消时返回 null。 */
  chooseWallpaper: () => Promise<WallpaperChooseResult | null>;
  /** 移除自定义背景图（同时删掉已入库的文件）。 */
  clearWallpaper: () => Promise<DesktopConfig>;
  getAppInfo: () => Promise<AppInfo>;
  openExternal: (url: string) => Promise<void>;
  showItemInFolder: (path: string) => Promise<void>;
  windowControls: WindowControlsApi;
  cache: CacheApi;
  /** DLNA 投放（局域网设备发现与控制）。 */
  dlna: DlnaApi;
  /** 小米妙播投送（主进程推 AAC，与 DLNA 设备拉 URL 的模式不同）。 */
  miplay: MiPlayApi;
  lyric: LyricApi;
  /** 弹出式播放窗口（独立播放窗口）的窗口间通道。 */
  nowPlaying: NowPlayingApi;
  taskbarPreview: TaskbarPreviewApi;
  /** OBS 叠加层（本机 HTTP 页面 + SSE）。 */
  overlay: OverlayApi;
  /** 自绘托盘菜单的窗口间通道。 */
  tray: TrayApi;
}

/* =============================================================
 * 小米妙播（MiPlay）
 *
 * 与 DLNA 的根本区别：
 * - DLNA：renderer 给设备 URL，设备自己从 CDN 拉
 * - MiPlay：renderer 侧 WebCodecs 编码 AAC-LC 48kHz → 主进程
 *          → 本地 TCP listener → 音箱反向连入 → 推流
 *
 * 所以 cast() 不接受曲目，只是建立连接。播放控制是控制推流线程。
 * ============================================================= */

/** 一台小米妙播设备（跨进程契约）。 */
export interface MiPlayRenderer {
  /** 设备稳定 IP。 */
  id: string;
  /**
   * mDNS 名字（如 `SoundFlow-Pad`）。端口扫描兜底时是 IP。
   *
   * 协议层的名字，不一定是用户认得的。
   */
  name: string;
  /** 硬件型号。端口扫描/手动添加时是空串。 */
  model: string;
  host: string;
  controlPort: number;
  /** 设备来源：mDNS 扫到的还是 8899 端口扫描兜底的。 */
  source: 'mdns' | 'port-scan';
  /**
   * 用户在米家里起的名字（`GET_DEVICE_INFO` 的 `miName`）。
   *
   * 发现阶段就会查（`ControlSession.fetchDeviceInfo`），比 `name` 更贴近
   * 用户认知——卡片标题优先显示它。查不到就是 `undefined`。
   */
  miName?: string;
  /** 米家房间名（`roomName`）。 */
  roomName?: string;
}

/** 活跃会话的运行期状态（renderer 轮询用）。 */
export interface MiPlayRuntimeStatus {
  /** 设备 id（host）。 */
  id: string;
  phase:
    | 'connecting'
    | 'bootstrapping'
    | 'preparing'
    | 'waiting_reverse'
    | 'rtsp_handshake'
    | 'streaming'
    | 'paused'
    | 'stopped'
    | 'error';
  sourceName: string;
  playbackDelayUs: number;
  timeOffsetUs: number;
  ausWritten: number;
  lastPtsUs: number;
  error: string;
  /** renderer 侧 setMediaInfo 上报的标题/艺术家（可选）。 */
  title?: string;
  artist?: string;
  /**
   * 电视此刻播到的位置（秒）。
   *
   * 推流模式下设备不回报进度，由主进程按「已送出 − 缓冲」算出来。
   * 本机进度条靠它推进：远端接管后本机 `<audio>` 静音，
   * `timeupdate` 不触发，`currentTime` 自己不会走。
   */
  positionSeconds?: number;
  /** 曲目总时长（秒）。0 = 还不知道。 */
  durationSeconds?: number;
  /** 是否暂停。注意 `phase` 在暂停时仍是 `streaming`。 */
  paused?: boolean;
  /** 这首放完了（AU 全部送完且都播到了）。自动切歌靠它。 */
  finished?: boolean;
  /**
   * 设备当前音量（0..100）。`undefined` = 还没读到。
   *
   * 握手后发一次 `GET_VOLUME(0x000e)` 读回来；之后每次 `setVolume`
   * 都会把新值写进主进程状态，所以调完不会「几秒后又变回 -」。
   *
   * 设备自己用遥控器改音量不会主动通知，那种情况下需要重新读。
   */
  volume?: number;
  /**
   * 设备元数据（`GET_DEVICE_INFO(0x001e)` 读到的）。
   *
   * `undefined` = 还没读到，或设备不支持这个查询。
   *
   * 用来显示设备真名而不是 IP：`miName` 是用户在米家里起的名字
   * （如「客厅电视」），`model` 是硬件型号（如 "Android TV"）。
   */
  deviceInfo?: MiPlayDeviceInfo;
}

/**
 * MiPlay 设备元数据。
 *
 * 全部来自 `GET_DEVICE_INFO(0x001e)` 的 KV TLV 应答，
 * 设备回什么就有什么，缺失的字段是 `undefined`。
 *
 * 字段来源（三家参考实现一致）：
 *   - cozyting `frame.rs` `DeviceInfoMeta`：`miName` / `roomName`
 *   - MiPlayForWindows `MiPlayFreshLegacyReceiverBootstrapPlan.cs`：20 个字段
 *   - sound-share `protocol.rs:2115`：`model`（实测电视回 "Android TV"）
 */
export interface MiPlayDeviceInfo {
  /** 用户在米家里给设备起的名字。最贴近用户认知，优先显示这个。 */
  miName?: string;
  /** 米家房间名，如「客厅」。 */
  roomName?: string;
  /** 硬件型号，如 "Android TV"。 */
  model?: string;
  /** 设备类型标识。 */
  deviceType?: string;
  /** 米家设备 ID，全局唯一，可用于识别同一台设备。 */
  miotDid?: string;
  /** 序列号。 */
  serialNumber?: string;
  /** ROM 版本。排查兼容性问题时有用。 */
  romVersion?: string;
  /** 声道（center / left / right），多房间音频用。 */
  channel?: string;
  /** 分组名，多房间场景。 */
  groupName?: string;
  /** 原始 KV，未识别的字段也留着。 */
  raw: Record<string, string>;
}

/**
 * 投送曲目的完整元数据。
 *
 * 电视上那张播放卡片要显示封面、歌名、歌手、专辑、时长和歌词，
 * 只给 title/artist 会得到一张几乎空白的卡片。
 */
export interface MiPlayMediaInfo {
  title: string;
  artist?: string;
  album?: string;
  /** 毫秒。 */
  durationMs?: number;
  /** data URL 或裸 base64（不含 `data:` 前缀）的 JPEG/PNG 封面。 */
  coverBase64?: string;
  /** base64(UTF-8 LRC) 歌词。没有就省略，别传空串。 */
  lyricsBase64?: string;
}

export interface MiPlayApi {
  discover: (timeoutMs?: number) => Promise<MiPlayRenderer[]>;
  known: () => Promise<MiPlayRenderer[]>;
  /**
   * 订阅「扫到一台设备」。
   *
   * mDNS 应答通常几十毫秒就到，而 8899 端口扫描要好几秒。之前两者
   * 一起等，用户必须等端口扫描跑完才看得到任何设备。现在扫描过程中
   * 每发现一台就推一次，界面增量展示。
   *
   * 同一台设备可能被推多次（mDNS 先给 IP 名、TXT 晚到再给真名），
   * 调用方按 `id` 合并即可。
   *
   * 返回取消订阅函数。
   */
  onDeviceFound: (callback: (device: MiPlayRenderer) => void) => () => void;
  addByAddress: (address: string) => Promise<MiPlayRenderer>;
  localAddresses: () => Promise<Array<{ address: string; iface: string }>>;
  listenError: () => Promise<string>;
  /**
   * 发起投送。
   *
   * `audioSrc` 是音频来源（`sakura://`、http(s)、`blob:`），
   * 渲染进程会 fetch 它并用 WebCodecs 解码编码，主进程只负责打包推流。
   */
  cast: (id: string, audioSrc?: string) => Promise<MiPlayRuntimeStatus>;
  status: (id: string) => Promise<MiPlayRuntimeStatus | null>;
  activeIds: () => Promise<string[]>;
  play: (id: string) => Promise<void>;
  pause: (id: string) => Promise<void>;
  setVolume: (id: string, level: number) => Promise<void>;
  setMuted: (id: string, muted: boolean) => Promise<void>;
  release: (id: string) => Promise<void>;
  /**
   * 上报曲目元数据。
   *
   * 只传 title/artist 是旧签名，仍支持；完整信息用 MiPlayMediaInfo。
   * 封面和歌词都要电视能显示，缺了它们电视上只有一个空白的播放卡片。
   */
  setMediaInfo: (
    id: string,
    titleOrInfo: string | MiPlayMediaInfo,
    artist?: string,
  ) => Promise<void>;
  /**
   * 重锚定时钟（切歌 / seek）。
   *
   * `startMs` 是曲目内的起始位置；非 0 时 PTS 和进度条都从这里起算。
   */
  /**
   * 重锚到指定位置。
   *
   * `anchorUs` 是多设备同步用的统一时间基准（主进程单调时钟，µs）。
   * 同一批设备传同一个值，`TIME_OFFSET` 就完全相同，播放位置对齐。
   */
  seekToStart: (id: string, startMs?: number, anchorUs?: number) => Promise<void>;
  /** 取一个统一时间锚点（µs，主进程单调时钟）。 */
  syncAnchor: (leadMs?: number) => Promise<number>;
  /** renderer WebCodecs 编码的 AAC AU → 主进程。 */
  pushFrame: (id: string, au: Buffer | Uint8Array, ptsUs: number) => void;
  /**
   * 同一帧 AU 广播给多台设备（多设备投放的主路径）。
   *
   * 编码只做一次，AU 复用。逐个调 `pushFrame` 会让同一份数据在 IPC 上
   * 传 N 次（3 台设备 = 138 次/s），这里一次带过目标列表。
   *
   * 主进程对每个 id 各自入队，队列互相独立——一台设备慢不会拖累其余。
   */
  pushFrameAll: (ids: string[], au: Buffer | Uint8Array, ptsUs: number) => void;
  /**
   * 待发 AU 数，供渲染进程做背压。
   *
   * 渲染进程编码一首歌只要两三秒，主进程按 46 AU/秒往外送。
   * 没有这个反馈，几秒内就能把队列灌爆，一丢帧就等于丢歌。
   */
  queueDepth: (id: string) => Promise<number>;
  /**
   * 批量取待发 AU 数（多设备背压用）。
   *
   * `waitForDrain` 每 30ms 轮询一次，逐台 `queueDepth` 在 3 台设备时
   * 就是 100 次/s 的 IPC 往返。一次拿回所有目标的深度，最慢的那台
   * 决定整体节奏。
   */
  queueDepths: (ids: string[]) => Promise<Record<string, number>>;
  /**
   * 告诉主进程「这首的 AU 已经推完了」。
   *
   * 主进程据此判断播完并触发自动切歌。
   */
  sourceEnded: (id: string) => void;
  /**
   * 订阅设备侧音量变化（设备上拧旋钮/遥控器改音量）。
   *
   * 设备通过 `0x0022 NOTIFY` 推送，主进程解出来后立刻转发。
   * 返回取消订阅函数。
   */
  onVolumeChanged: (callback: (id: string, volume: number) => void) => () => void;
  /**
   * 订阅「会话异常结束」。
   *
   * 设备意外退出（断电、切 App、Wi-Fi 断）时 socket 会 ECONNRESET。
   * 主进程捕获后推这个事件，渲染侧据此弹 toast 并收尾投放状态。
   */
  onSessionEnded: (callback: (id: string, reason: string) => void) => () => void;
}
