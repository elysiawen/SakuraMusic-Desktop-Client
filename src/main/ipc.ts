import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { CACHE_KINDS, type CacheKind, type CacheStats } from '@shared/cache';
import type {
  AppInfo,
  AudioCacheState,
  DesktopConfig,
  DesktopConfigPatch,
  DesktopLyricState,
  NowPlayingCommand,
  SaveServerInput,
  ServerProbeResult,
  TaskbarPreviewImage,
  TrayCommand,
  TrayMenuState,
  TrayMenuWindowSize,
} from '@shared/ipc';
import { clearSessionCookie } from './auth/cookieVault';
import { clearCache, getCacheStats, trimCache } from './cache/index';
import { queryAudioCacheState } from './cache/audio';
import { clearServer, getConfig, saveConfig, saveServer } from './config/store';
import { normalizeBaseUrl } from './config/url';
import {
  beginLyricDrag,
  endLyricDrag,
  getLyricState,
  moveLyricDrag,
  pushLyricState,
  setLyricUnlockArea,
} from './lyric';
import {
  closeNowPlayingWindow,
  focusNowPlayingWindow,
  getNowPlayingState,
  isNowPlayingOpen,
  openNowPlayingWindow,
  pushNowPlayingState,
} from './nowPlayingWindow';
import { logTaskbarPreview, setTaskbarPreviewImage } from './windows/taskbarPreview';
import { getOverlayStatus, pushOverlayState } from './overlay/server';
import { applyTrayWindowSize, getTrayMenuState, hideTrayMenu, pushTrayMenuState } from './trayMenu';
import { probeServer } from './bff/gateway';
import { clearWallpaperFiles, importWallpaper } from './wallpaper';

interface IpcContext {
  getMainWindow: () => BrowserWindow | null;
  /** 配置写盘后调用：同步歌词窗口、刷新托盘、广播 lyric:prefs。 */
  onConfigChanged?: (config: DesktopConfig) => void;
}

/** 供托盘原生菜单调用：动作分发与渲染进程走同一套逻辑。 */
let registeredContext: IpcContext | null = null;

export function dispatchTrayCommand(command: TrayCommand): void {
  const context = registeredContext;
  if (!context || !command || typeof command !== 'object') return;

  switch (command.type) {
    case 'hide':
      hideTrayMenu();
      return;
    case 'toggleDesktopLyric':
      // 直接落盘即可：onConfigChanged 会同步歌词窗口并广播给所有窗口。
      context.onConfigChanged?.(saveConfig({ desktopLyric: !getConfig().desktopLyric }));
      return;
    case 'toggleLyricLocked': {
      const config = getConfig();
      if (!config.desktopLyric) return;
      context.onConfigChanged?.(saveConfig({ lyricLocked: !config.lyricLocked }));
      return;
    }
    case 'quit':
      app.quit();
      return;
    default:
      break;
  }

  // 其余动作需要播放器/路由/登录态，统一交给主窗口执行。
  const main = context.getMainWindow();
  if (!main || main.isDestroyed()) return;
  if (command.type === 'openSettings' || command.type === 'switchAccount') {
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
  }
  main.webContents.send('tray:command', command);
}

function windowOf(event: IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender);
}

export function registerIpc(context: IpcContext): void {
  registeredContext = context;
  ipcMain.handle('config:get', (): DesktopConfig => getConfig());

  ipcMain.handle(
    'config:save-server',
    (_event, input: SaveServerInput): DesktopConfig => {
      const previous = getConfig();
      const next = saveServer({
        baseUrl: normalizeBaseUrl(input?.baseUrl ?? ''),
        allowInvalidCert: input?.allowInvalidCert === true,
      });
      // 换了服务器就等于换了账号体系：旧会话令牌不能带过去。
      if (next.baseUrl !== previous.baseUrl) {
        clearSessionCookie();
      }
      return next;
    },
  );

  ipcMain.handle('config:clear-server', (): DesktopConfig => {
    clearSessionCookie();
    return clearServer();
  });

  ipcMain.handle('config:update', (_event, patch: DesktopConfigPatch): DesktopConfig => {
    // 只允许改偏好字段；服务器地址必须走 saveServer，避免绕过换服务器时的清理逻辑。
    const {
      deviceName,
      closeToTray,
      dlnaEnabled,
      miplayEnabled,
      audioCacheMb,
      coverCacheMb,
      lyricCacheDays,
      metaCacheDays,
      downloadDir,
      desktopLyric,
      lyricLocked,
      lyricFontSize,
      lyricColor,
      lyricFollowTheme,
      lyricOpacity,
      lyricWordMode,
      lyricShowTrans,
      lyricTwoLine,
      taskbarPreview,
      obsOverlay,
      obsOverlayPort,
      wallpaperFile,
      wallpaperBlur,
      wallpaperOpacity,
      wallpaperDim,
      sidebarBlur,
      sidebarOpacity,
      playerBarBlur,
      playerBarOpacity,
    } = patch ?? {};
    const next = saveConfig({
      deviceName,
      closeToTray,
      dlnaEnabled,
      miplayEnabled,
      audioCacheMb,
      coverCacheMb,
      lyricCacheDays,
      metaCacheDays,
      downloadDir,
      desktopLyric,
      lyricLocked,
      lyricFontSize,
      lyricColor,
      lyricFollowTheme,
      lyricOpacity,
      lyricWordMode,
      lyricShowTrans,
      lyricTwoLine,
      taskbarPreview,
      obsOverlay,
      obsOverlayPort,
      wallpaperFile,
      wallpaperBlur,
      wallpaperOpacity,
      wallpaperDim,
      sidebarBlur,
      sidebarOpacity,
      playerBarBlur,
      playerBarOpacity,
    });
    // 额度调小后立刻按 LRU 压回去，设置页的占用统计也会随之下降。
    trimCache('audio');
    trimCache('cover');
    context.onConfigChanged?.(next);
    return next;
  });

  // 主窗口推播放快照 → 缓存一帧并转发给歌词窗口。
  ipcMain.on('lyric:push', (_event, state: DesktopLyricState): void => {
    if (!state || typeof state !== 'object') return;
    pushLyricState(state);
  });

  ipcMain.handle('lyric:get-state', (): DesktopLyricState | null => getLyricState());

  // 歌词窗口拖动：窗口不再是原生拖拽区（否则右键会弹 Windows 系统菜单），
  // 改由渲染端上报指针位移，主进程按位移挪窗口。
  // 渲染端只上报指针的 CSS 像素位移，主进程累加后挪窗口。
  ipcMain.on('lyric:drag-start', (): void => beginLyricDrag());
  ipcMain.on('lyric:drag-move', (_event, dx: unknown, dy: unknown): void => {
    if (typeof dx !== 'number' || typeof dy !== 'number') return;
    moveLyricDrag(dx, dy);
  });
  ipcMain.on('lyric:drag-end', (): void => endLyricDrag());
  ipcMain.on('lyric:unlock-area', (_event, rect: unknown): void => {
    setLyricUnlockArea(rect as { x: number; y: number; width: number; height: number } | null);
  });

  // 主窗口画好的任务栏预览卡片与按钮图标 → 主进程（仅 Windows 使用）。
  ipcMain.on('taskbar-preview:push', (_event, image: TaskbarPreviewImage): void => {
    if (!image || typeof image !== 'object') return;
    setTaskbarPreviewImage(image);
  });

  // 真机链路诊断：渲染端回报命令执行情况，和主进程写进同一份日志。
  ipcMain.on('taskbar-preview:ack', (_event, line: unknown): void => {
    if (typeof line === 'string') logTaskbarPreview(`RENDERER ${line}`);
  });

  ipcMain.handle('cache:stats', (): CacheStats => getCacheStats());

  ipcMain.handle('cache:clear', (_event, kind?: unknown): CacheStats => {
    if (kind === undefined) clearCache();
    else if (CACHE_KINDS.includes(kind as CacheKind)) clearCache(kind as CacheKind);
    return getCacheStats();
  });

  /** 渲染进程查询某首音频的本地缓存状态（磁盘实查，无副作用）。 */
  ipcMain.handle(
    'cache:audio-check',
    (_event, key: string): AudioCacheState => queryAudioCacheState(key),
  );

  // ---- 弹出式播放窗口（独立播放窗口）：窗口间中转站 ----

  ipcMain.handle('np:open', (_event, dark?: unknown): void => {
    openNowPlayingWindow(dark === true);
  });
  ipcMain.handle('np:is-open', (): boolean => isNowPlayingOpen());
  ipcMain.handle('np:focus', (): void => {
    focusNowPlayingWindow();
  });
  ipcMain.handle('np:close', (): void => {
    closeNowPlayingWindow();
  });
  ipcMain.handle('np:get-state', (): unknown => getNowPlayingState());
  ipcMain.on('np:push', (_event, state: unknown): void => {
    pushNowPlayingState(state);
  });
  ipcMain.on('np:command', (_event, command: NowPlayingCommand): void => {
    // 命令回主窗口执行：弹出窗口只出嘴不出手。
    const main = context.getMainWindow();
    if (main && !main.isDestroyed()) {
      // 「缩回播放器」和「点歌手/专辑跳转」都要把主窗口叫回来：
      // 页面要么缩回去了、要么切到了别的路由，用户得看得见。
      if (command.type === 'popIn' || command.type === 'navigate') {
        if (main.isMinimized()) main.restore();
        main.show();
        main.focus();
      }
      main.webContents.send('np:command', command);
    }
  });

  // ---- 自绘托盘菜单 ----

  // ---- OBS 叠加层 ----

  ipcMain.on('overlay:push-state', (_event, state: unknown): void => {
    pushOverlayState(state);
  });

  ipcMain.handle('overlay:status', () => getOverlayStatus());

  ipcMain.on('tray:push-state', (_event, state: TrayMenuState): void => {
    if (!state || typeof state !== 'object') return;
    pushTrayMenuState(state);
  });

  ipcMain.handle('tray:get-state', (): TrayMenuState | null => getTrayMenuState());

  // 菜单窗口挂载后上报卡片实际尺寸：主进程把窗口收缩到刚好包住卡片并定位。
  ipcMain.handle('tray:report-size', (_event, size: TrayMenuWindowSize): void => {
    if (!size || typeof size !== 'object') return;
    applyTrayWindowSize(size.width, size.height);
  });

  ipcMain.on('tray:hide', (): void => {
    hideTrayMenu();
  });

  ipcMain.on('tray:command', (_event, command: TrayCommand): void => {
    dispatchTrayCommand(command);
  });

  ipcMain.handle('dialog:choose-directory', async (event): Promise<string | null> => {
    const options: Electron.OpenDialogOptions = {
      title: '选择下载目录',
      properties: ['openDirectory', 'createDirectory'],
    };
    const window = windowOf(event);
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled) return null;
    return result.filePaths[0] ?? null;
  });

  /*
   * 选一张背景图。
   *
   * 选完就立刻复制进 userData：用户接下来很可能把原图挪走或删掉，
   * 直接引用原路径的话下次启动背景就静默消失了。
   */
  ipcMain.handle(
    'wallpaper:choose',
    async (event): Promise<{ config: DesktopConfig; error?: string } | null> => {
      const options: Electron.OpenDialogOptions = {
        title: '选择背景图',
        properties: ['openFile'],
        filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'] }],
      };
      const window = windowOf(event);
      const result = window
        ? await dialog.showOpenDialog(window, options)
        : await dialog.showOpenDialog(options);
      // 用户取消：返回 null 让渲染端什么都不做（不要弹 toast）。
      if (result.canceled || !result.filePaths[0]) return null;

      const picked = await importWallpaper(result.filePaths[0]);
      if (!picked.file) return { config: getConfig(), error: picked.error ?? '读取图片失败' };

      const next = saveConfig({ wallpaperFile: picked.file });
      context.onConfigChanged?.(next);
      return { config: next };
    },
  );

  // 移除背景图：清配置 + 删文件，别在 userData 里留垃圾。
  ipcMain.handle('wallpaper:clear', async (): Promise<DesktopConfig> => {
    await clearWallpaperFiles();
    const next = saveConfig({ wallpaperFile: null });
    context.onConfigChanged?.(next);
    return next;
  });

  ipcMain.handle(
    'server:test',
    (_event, input: SaveServerInput): Promise<ServerProbeResult> =>
      probeServer(input?.baseUrl ?? '', input?.allowInvalidCert === true),
  );

  ipcMain.handle('auth:clear-session', (): { ok: boolean } => {
    clearSessionCookie();
    return { ok: true };
  });

  ipcMain.handle('app:info', (): AppInfo => {
    return {
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      node: process.versions.node,
    };
  });

  ipcMain.handle('window:minimize', (event): void => {
    windowOf(event)?.minimize();
  });

  ipcMain.handle('window:toggle-maximize', (event): boolean => {
    const window = windowOf(event);
    if (!window) return false;
    if (window.isMaximized()) {
      window.unmaximize();
      return false;
    }
    window.maximize();
    return true;
  });

  ipcMain.handle('window:close', (event): void => {
    windowOf(event)?.close();
  });

  ipcMain.handle('window:is-maximized', (event): boolean => {
    return windowOf(event)?.isMaximized() ?? false;
  });

  ipcMain.handle('shell:open-external', async (_event, url: string): Promise<void> => {
    if (/^https?:\/\//i.test(url)) await shell.openExternal(url);
  });

  ipcMain.handle('shell:show-item', (_event, path: string): void => {
    if (path) shell.showItemInFolder(path);
  });
}
