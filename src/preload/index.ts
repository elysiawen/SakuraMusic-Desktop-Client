import { contextBridge, ipcRenderer } from 'electron';
import type { CacheKind, CacheStats } from '@shared/cache';
import type {
  AppInfo,
  CastCastResult,
  CastNowPlaying,
  CastRenderer,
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

  cast: {
    discover: (timeoutMs?: number): Promise<CastRenderer[]> =>
      ipcRenderer.invoke('cast:discover', timeoutMs),
    known: (): Promise<CastRenderer[]> => ipcRenderer.invoke('cast:known'),
    addByAddress: (address: string): Promise<CastRenderer> =>
      ipcRenderer.invoke('cast:add-by-address', address),
    localAddresses: (): Promise<Array<{ address: string; iface: string }>> =>
      ipcRenderer.invoke('cast:local-addresses'),
    listenError: (): Promise<string> => ipcRenderer.invoke('cast:listen-error'),
    cast: (id: string, track: DlnaTrackInput, quality?: string): Promise<CastCastResult> =>
      ipcRenderer.invoke('cast:cast', id, track, quality),
    status: (id: string): Promise<CastNowPlaying | null> =>
      ipcRenderer.invoke('cast:status', id),
    play: (id: string): Promise<void> => ipcRenderer.invoke('cast:play', id),
    pause: (id: string): Promise<void> => ipcRenderer.invoke('cast:pause', id),
    seek: (id: string, seconds: number): Promise<void> =>
      ipcRenderer.invoke('cast:seek', id, seconds),
    setVolume: (id: string, level: number): Promise<void> =>
      ipcRenderer.invoke('cast:set-volume', id, level),
    setMuted: (id: string, muted: boolean): Promise<void> =>
      ipcRenderer.invoke('cast:set-muted', id, muted),
    release: (id: string): Promise<void> => ipcRenderer.invoke('cast:release', id),

    /**
     * 订阅「会话异常结束」。
     *
     * 设备意外退出（断电、切 App、Wi-Fi 断）时 TLS socket 会断开。
     * 主进程捕获后推这个事件，渲染侧据此弹 toast 并收尾投放状态。
     *
     * 返回取消订阅函数。
     */
    onSessionEnded: (callback: (id: string, reason: string) => void): (() => void) => {
      const listener = (_e: unknown, id: string, reason: string): void => callback(id, reason);
      ipcRenderer.on('cast:session-ended', listener);
      return () => ipcRenderer.removeListener('cast:session-ended', listener);
    },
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
    /** renderer WebCodecs 编码好的 AAC AU 推给主进程 MiPlaySession。 */
    pushFrame: (id: string, au: Buffer | Uint8Array, ptsUs: number): void => {
      // 注意：invoke 是 async，但我们不想每帧都 await（48000/1024 ≈ 46 帧/秒）
      // 用 send 更合适，但 send 不等待响应。这里用 invoke 但不 await，让 IPC 队列自己排。
      void ipcRenderer.invoke('miplay:push-frame', id, au, ptsUs);
    },
    /** 待发 AU 数，渲染进程用它做背压。 */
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
