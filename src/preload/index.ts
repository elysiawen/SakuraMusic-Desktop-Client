import { contextBridge, ipcRenderer } from 'electron';
import type { CacheKind, CacheStats } from '@shared/cache';
import type {
  AppInfo,
  DesktopApi,
  DesktopConfig,
  DesktopConfigPatch,
  DesktopLyricState,
  DlnaCastResult,
  DlnaNowPlaying,
  DlnaRenderer,
  DlnaTrackInput,
  DlnaVolume,
  LyricUnlockArea,
  MiPlayMediaInfo,
  MiPlayRenderer,
  MiPlayRuntimeStatus,
  NowPlayingCommand,
  OverlayState,
  OverlayStatus,
  TaskbarPreviewCommand,
  TaskbarPreviewImage,
  TrayCommand,
  TrayMenuState,
  TrayMenuWindowSize,
  SaveServerInput,
  ServerProbeResult,
  WallpaperChooseResult,
} from '@shared/ipc';

/**
 * 渲染进程唯一的特权入口。
 *
 * 这里只暴露最小必要的方法：配置、服务器探测、窗口控制、外链。
 * 会话 Cookie 与网关请求全部在主进程，渲染进程拿不到任何令牌。
 */

const api: DesktopApi = {
  platform: process.platform,

  getConfig: (): Promise<DesktopConfig> => ipcRenderer.invoke('config:get'),
  saveServer: (input: SaveServerInput): Promise<DesktopConfig> =>
    ipcRenderer.invoke('config:save-server', input),
  clearServer: (): Promise<DesktopConfig> => ipcRenderer.invoke('config:clear-server'),
  testServer: (input: SaveServerInput): Promise<ServerProbeResult> =>
    ipcRenderer.invoke('server:test', input),
  clearSession: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('auth:clear-session'),
  updateConfig: (patch: DesktopConfigPatch): Promise<DesktopConfig> =>
    ipcRenderer.invoke('config:update', patch),
  chooseDirectory: (): Promise<string | null> => ipcRenderer.invoke('dialog:choose-directory'),
  chooseWallpaper: (): Promise<WallpaperChooseResult | null> =>
    ipcRenderer.invoke('wallpaper:choose'),
  clearWallpaper: (): Promise<DesktopConfig> => ipcRenderer.invoke('wallpaper:clear'),
  getAppInfo: (): Promise<AppInfo> => ipcRenderer.invoke('app:info'),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:open-external', url),
  showItemInFolder: (path: string): Promise<void> => ipcRenderer.invoke('shell:show-item', path),

  cache: {
    stats: (): Promise<CacheStats> => ipcRenderer.invoke('cache:stats'),
    clear: (kind?: CacheKind): Promise<CacheStats> => ipcRenderer.invoke('cache:clear', kind),
    audioCheck: (key: string) =>
      ipcRenderer.invoke('cache:audio-check', key) as Promise<'full' | null>,
  },

  dlna: {
    discover: (timeoutMs?: number): Promise<DlnaRenderer[]> =>
      ipcRenderer.invoke('dlna:discover', timeoutMs),
    known: (): Promise<DlnaRenderer[]> => ipcRenderer.invoke('dlna:known'),
    /**
     * 订阅「扫到一台设备」（增量发现）。
     *
     * SSDP 应答几十毫秒就到，但每台还要拉 `description.xml` 才知道名字。
     * 主进程谁先就绪谁先推，界面立刻渲染这张卡片。返回取消订阅函数。
     */
    onRendererFound: (callback: (renderer: DlnaRenderer) => void): (() => void) => {
      const listener = (_e: unknown, renderer: DlnaRenderer): void => callback(renderer);
      ipcRenderer.on('dlna:renderer-found', listener);
      return () => ipcRenderer.removeListener('dlna:renderer-found', listener);
    },
    listenError: (): Promise<string> => ipcRenderer.invoke('dlna:listen-error'),
    addByLocation: (location: string): Promise<DlnaRenderer> =>
      ipcRenderer.invoke('dlna:add-by-location', location),
    localAddresses: (): Promise<Array<{ address: string; iface: string }>> =>
      ipcRenderer.invoke('dlna:local-addresses'),
    cast: (
      rendererId: string,
      track: DlnaTrackInput,
      quality?: string,
    ): Promise<DlnaCastResult> =>
      ipcRenderer.invoke('dlna:cast', rendererId, track, quality),
    nowPlaying: (rendererId: string): Promise<DlnaNowPlaying> =>
      ipcRenderer.invoke('dlna:now-playing', rendererId),
    getVolume: (rendererId: string): Promise<DlnaVolume> =>
      ipcRenderer.invoke('dlna:get-volume', rendererId),
    setVolume: (rendererId: string, volume: number): Promise<DlnaVolume> =>
      ipcRenderer.invoke('dlna:set-volume', rendererId, volume),
    setMute: (rendererId: string, mute: boolean): Promise<DlnaVolume> =>
      ipcRenderer.invoke('dlna:set-mute', rendererId, mute),
    play: (rendererId: string): Promise<void> => ipcRenderer.invoke('dlna:play', rendererId),
    pause: (rendererId: string): Promise<void> => ipcRenderer.invoke('dlna:pause', rendererId),
    stop: (rendererId: string): Promise<void> => ipcRenderer.invoke('dlna:stop', rendererId),
    seek: (rendererId: string, target: string): Promise<void> =>
      ipcRenderer.invoke('dlna:seek', rendererId, target),
  },

  miplay: {
    discover: (timeoutMs?: number): Promise<MiPlayRenderer[]> =>
      ipcRenderer.invoke('miplay:discover', timeoutMs),
    known: (): Promise<MiPlayRenderer[]> => ipcRenderer.invoke('miplay:known'),
    addByAddress: (address: string): Promise<MiPlayRenderer> =>
      ipcRenderer.invoke('miplay:add-by-address', address),
    localAddresses: (): Promise<Array<{ address: string; iface: string }>> =>
      ipcRenderer.invoke('miplay:local-addresses'),
    listenError: (): Promise<string> => ipcRenderer.invoke('miplay:listen-error'),
    cast: (id: string, audioSrc?: string): Promise<MiPlayRuntimeStatus> =>
      ipcRenderer.invoke('miplay:cast', id, audioSrc),
    status: (id: string): Promise<MiPlayRuntimeStatus | null> =>
      ipcRenderer.invoke('miplay:status', id),
    activeIds: (): Promise<string[]> => ipcRenderer.invoke('miplay:active-ids'),
    play: (id: string): Promise<void> => ipcRenderer.invoke('miplay:play', id),
    pause: (id: string): Promise<void> => ipcRenderer.invoke('miplay:pause', id),
    setVolume: (id: string, level: number): Promise<void> =>
      ipcRenderer.invoke('miplay:set-volume', id, level),
    setMuted: (id: string, muted: boolean): Promise<void> =>
      ipcRenderer.invoke('miplay:set-muted', id, muted),
    release: (id: string): Promise<void> => ipcRenderer.invoke('miplay:release', id),
    /**
     * 上报曲目元数据。可传旧的 (id, title, artist)，也可传完整的 MiPlayMediaInfo。
     * 完整形式带封面/专辑/时长/歌词，电视上那张播放卡片才有内容。
     */
    setMediaInfo: (
      id: string,
      titleOrInfo: string | MiPlayMediaInfo,
      artist?: string,
    ): Promise<void> => ipcRenderer.invoke('miplay:set-media-info', id, titleOrInfo, artist),
    /**
     * 重锚到指定位置。
     *
     * `anchorUs` 是多设备同步用的统一时间基准（主进程
     * `performance.now() * 1000` 基准）。同一批设备传同一个值，
     * 它们的 `TIME_OFFSET` 就完全相同，播放位置也就对齐了。
     * 不传则退回「各自取当前时刻」。
     */
    seekToStart: (id: string, startMs?: number, anchorUs?: number): Promise<void> =>
      ipcRenderer.invoke('miplay:seek-to-start', id, startMs ?? 0, anchorUs),
    /**
     * 取一个统一时间锚点（µs，主进程单调时钟）。
     *
     * 锚点必须由主进程生成：`nowUs` 底层是 `performance.now()`，
     * 那是进程内时钟，渲染进程和主进程的数值不可比。
     *
     * `leadMs` 是提前量，给各设备留出收到指令、开始推流的时间。
     */
    syncAnchor: (leadMs?: number): Promise<number> =>
      ipcRenderer.invoke('miplay:sync-anchor', leadMs) as Promise<number>,
    /**
     * renderer WebCodecs 编码好的 AAC AU 推给主进程 MiPlaySession。
     *
     * **用 `send` 而不是 `invoke`。**
     *
     * 之前这里写 `void ipcRenderer.invoke(...)`，注释说「不 await，让 IPC
     * 队列自己排」。但 `invoke` 是请求-应答语义：主进程每处理一帧都要
     * 回一个 resolve 消息，渲染进程每帧也要建一个 Promise 挂进
     * `pendingReplies`。46 AU/s × N 台设备全是**没人要的**往返。
     *
     * 单设备时这还只是浪费；3 台设备 + 沉浸式歌词页（WebGL 常驻）时，
     * 每秒 138 次 Promise 分配 + 138 次跨进程应答，主线程明显掉帧。
     *
     * 这一帧本来就是单向数据流：主进程收下入队，没有任何返回值可用。
     * 用 `send` 就只剩一次序列化 + 一次 IPC 投递。
     */
    pushFrame: (id: string, au: Buffer | Uint8Array, ptsUs: number): void => {
      ipcRenderer.send('miplay:push-frame', id, au, ptsUs);
    },
    /**
     * 同一帧广播给多台设备。
     *
     * 多设备投放时编码只做一次，AU 复用。逐个 `pushFrame` 会把同一份
     * 数据在 IPC 上传 N 次；这里一次带过目标列表，主进程对每个 id
     * 各自入队（队列互相独立，一台慢不拖累其余）。
     */
    pushFrameAll: (ids: string[], au: Buffer | Uint8Array, ptsUs: number): void => {
      if (ids.length === 0) return;
      ipcRenderer.send('miplay:push-frame-all', ids, au, ptsUs);
    },
    /**
     * 订阅「扫到一台设备」（增量发现）。
     *
     * 主进程在扫描过程中每发现一台就推一次，界面立刻渲染这张卡片，
     * 不用等整轮扫描结束。返回取消订阅函数。
     */
    onDeviceFound: (callback: (device: MiPlayRenderer) => void): (() => void) => {
      const listener = (_e: unknown, device: MiPlayRenderer): void => callback(device);
      ipcRenderer.on('miplay:device-found', listener);
      return () => ipcRenderer.removeListener('miplay:device-found', listener);
    },
    /**
     * 批量取待发 AU 数。
     *
     * `waitForDrain` 每 30ms 轮询一次，逐台调 `queueDepth` 在 3 台设备时
     * 是 100 次/s 的往返。一次拿回所有目标的深度。
     */
    queueDepths: (ids: string[]): Promise<Record<string, number>> =>
      ipcRenderer.invoke('miplay:queue-depths', ids) as Promise<Record<string, number>>,
    /** 待发 AU 数（单台，保留给诊断脚本）。 */
    queueDepth: (id: string): Promise<number> =>
      ipcRenderer.invoke('miplay:queue-depth', id) as Promise<number>,
    sourceEnded: (id: string): void => {
      ipcRenderer.send('miplay:source-ended', id);
    },
    /**
     * 订阅设备侧音量变化。
     *
     * 用户在设备上用遥控器/旋钮改音量时，设备推 `0x0022 NOTIFY`，
     * 主进程解出来后立刻发这个事件——客户端数字即时跟着动，
     * 不用等 1.5 秒轮询。
     *
     * 返回取消订阅函数。
     */
    onVolumeChanged: (
      callback: (id: string, volume: number) => void,
    ): (() => void) => {
      const listener = (_e: unknown, id: string, volume: number): void => callback(id, volume);
      ipcRenderer.on('miplay:volume-changed', listener);
      return () => ipcRenderer.removeListener('miplay:volume-changed', listener);
    },

    /**
     * 订阅「会话异常结束」。
     *
     * 设备意外退出（断电、切 App、Wi-Fi 断）时 socket 会 ECONNRESET。
     * 主进程捕获后推这个事件，渲染侧弹一条 toast——否则用户只看到
     * 界面停在「正在播放」但一点声音都没有，不知道为什么。
     *
     * 返回取消订阅函数。
     */
    onSessionEnded: (callback: (id: string, reason: string) => void): (() => void) => {
      const listener = (_e: unknown, id: string, reason: string): void => callback(id, reason);
      ipcRenderer.on('miplay:session-ended', listener);
      return () => ipcRenderer.removeListener('miplay:session-ended', listener);
    },
  },

  lyric: {
    pushState: (state: DesktopLyricState): void => {
      ipcRenderer.send('lyric:push', state);
    },
    getState: (): Promise<DesktopLyricState | null> => ipcRenderer.invoke('lyric:get-state'),
    onState: (callback: (state: DesktopLyricState) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: DesktopLyricState): void =>
        callback(state);
      ipcRenderer.on('lyric:state', listener);
      return () => {
        ipcRenderer.removeListener('lyric:state', listener);
      };
    },
    onHover: (callback: (hovered: boolean) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, hovered: boolean): void =>
        callback(hovered);
      ipcRenderer.on('lyric:hover', listener);
      return () => {
        ipcRenderer.removeListener('lyric:hover', listener);
      };
    },
    onPrefs: (callback: (config: DesktopConfig) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, config: DesktopConfig): void =>
        callback(config);
      ipcRenderer.on('lyric:prefs', listener);
      return () => {
        ipcRenderer.removeListener('lyric:prefs', listener);
      };
    },
    startDrag: (): void => {
      ipcRenderer.send('lyric:drag-start');
    },
    dragMove: (dx: number, dy: number): void => {
      ipcRenderer.send('lyric:drag-move', dx, dy);
    },
    endDrag: (): void => {
      ipcRenderer.send('lyric:drag-end');
    },
    setUnlockArea: (rect: LyricUnlockArea | null): void => {
      ipcRenderer.send('lyric:unlock-area', rect);
    },
  },

  nowPlaying: {
    open: (dark = false): Promise<void> => ipcRenderer.invoke('np:open', dark),
    isOpen: (): Promise<boolean> => ipcRenderer.invoke('np:is-open'),
    focus: (): Promise<void> => ipcRenderer.invoke('np:focus'),
    closeWindow: (): Promise<void> => ipcRenderer.invoke('np:close'),
    pushState: (state: unknown): void => {
      ipcRenderer.send('np:push', state);
    },
    getState: (): Promise<unknown> => ipcRenderer.invoke('np:get-state'),
    onState: (callback: (state: unknown) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: unknown): void =>
        callback(state);
      ipcRenderer.on('np:state', listener);
      return () => {
        ipcRenderer.removeListener('np:state', listener);
      };
    },
    sendCommand: (command: NowPlayingCommand): void => {
      ipcRenderer.send('np:command', command);
    },
    onCommand: (callback: (command: NowPlayingCommand) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, command: NowPlayingCommand): void =>
        callback(command);
      ipcRenderer.on('np:command', listener);
      return () => {
        ipcRenderer.removeListener('np:command', listener);
      };
    },
    onOpenChange: (callback: (open: boolean) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, open: boolean): void => callback(open);
      ipcRenderer.on('np:open-change', listener);
      return () => {
        ipcRenderer.removeListener('np:open-change', listener);
      };
    },
  },

  taskbarPreview: {
    push: (image: TaskbarPreviewImage): void => {
      ipcRenderer.send('taskbar-preview:push', image);
    },
    onCommand: (callback: (command: TaskbarPreviewCommand) => void): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        command: TaskbarPreviewCommand,
      ): void => callback(command);
      ipcRenderer.on('taskbar-preview:command', listener);
      return () => {
        ipcRenderer.removeListener('taskbar-preview:command', listener);
      };
    },
    ack: (line: string): void => {
      ipcRenderer.send('taskbar-preview:ack', line);
    },
  },

  overlay: {
    pushState: (state: OverlayState): void => {
      ipcRenderer.send('overlay:push-state', state);
    },
    status: (): Promise<OverlayStatus> => ipcRenderer.invoke('overlay:status'),
  },

  tray: {
    pushState: (state: TrayMenuState): void => {
      ipcRenderer.send('tray:push-state', state);
    },
    getState: (): Promise<TrayMenuState | null> => ipcRenderer.invoke('tray:get-state'),
    onState: (callback: (state: TrayMenuState) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: TrayMenuState): void =>
        callback(state);
      ipcRenderer.on('tray:state', listener);
      return () => {
        ipcRenderer.removeListener('tray:state', listener);
      };
    },
    reportSize: (size: TrayMenuWindowSize): Promise<void> =>
      ipcRenderer.invoke('tray:report-size', size),
    sendCommand: (command: TrayCommand): void => {
      ipcRenderer.send('tray:command', command);
    },
    onCommand: (callback: (command: TrayCommand) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, command: TrayCommand): void =>
        callback(command);
      ipcRenderer.on('tray:command', listener);
      return () => {
        ipcRenderer.removeListener('tray:command', listener);
      };
    },
    hide: (): void => {
      ipcRenderer.send('tray:hide');
    },
  },

  windowControls: {
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: (): Promise<boolean> => ipcRenderer.invoke('window:toggle-maximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke('window:is-maximized'),
    onMaximizedChange: (callback: (maximized: boolean) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, value: boolean): void => callback(value);
      ipcRenderer.on('window:maximized', listener);
      return () => {
        ipcRenderer.removeListener('window:maximized', listener);
      };
    },
  },

};

contextBridge.exposeInMainWorld('sakura', api);
