import { app, BrowserWindow, dialog, Tray } from 'electron';
import { join } from 'node:path';
import { APP_ID, APP_NAME } from '@shared/constants';
import type { DesktopConfig } from '@shared/ipc';
// 托盘图标与窗口/安装包图标同源。
import appIcon from '../../build/icon.png?asset';
// macOS 图标按系统规范留了透明边距，Dock / 启动台里不会比其他应用大一圈。
import macAppIcon from '../../build/icon-mac.png?asset';
import { startBff, type BffHandle } from './bff/server';
import { cleanupTempFiles } from './cache/index';
import { getConfig } from './config/store';
import { closeDatabase, initDatabase } from './db';
import { closeDesktopLyric, syncDesktopLyric } from './lyric';
import { pruneMissingFiles } from './offline/store';
import { installMenu } from './menu';
import { registerIpc } from './ipc';
import { disposeDlna, registerDlnaIpc, setDlnaEnabled } from './lan/dlna/ipc';
import { disposeMiPlay, registerMiPlayIpc, setMiPlayEnabled } from './lan/miplay/ipc';
import { closeNowPlayingWindow, initNowPlayingWindow } from './nowPlayingWindow';
import { closeOverlayServer, syncOverlayServer } from './overlay/server';
import { registerAppProtocol, registerAppScheme } from './protocol';
import {
  destroyTrayMenu,
  hideTrayMenu,
  initTrayMenu,
  isTrayMenuOpen,
  setTrayMenuConfig,
  showTrayMenu,
} from './trayMenu';
import { createMainWindow } from './windows/main';
import {
  disposeTaskbarPreview,
  initTaskbarPreview,
  logTaskbarPreview,
  syncTaskbarPreview,
} from './windows/taskbarPreview';

// 必须在 app.whenReady() 之前：把 sakura:// 声明成标准、安全、可流式的 scheme，
// 页面才有固定 origin（dev / release 一致），localStorage 不再随端口漂移。
registerAppScheme();

// 一起听/房间镜像需要不经过用户手势也能起播。
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.setName(APP_NAME);

/*
 * 全局兜底：主进程里任何漏掉的异常都不要变成原生弹窗。
 *
 * ## 为什么需要
 *
 * Electron 主进程默认行为是：未捕获异常 → 弹一个系统级错误对话框
 *
 *     A JavaScript error occurred in the main process
 *     Uncaught Exception: Error: read ECONNRESET
 *
 * 这个框挡在最前面、必须点确定才能继续，看起来像应用崩了。
 * 而实际情况往往只是「电视那边退出了」这种正常网络事件。
 *
 * ## 为什么不在各处 catch 就够了
 *
 * 已经给 MiPlay 的 socket 都挂了 error 监听，但：
 *   - 将来加新协议/新 socket 时容易漏
 *   - 第三方库内部的异步回调也可能抛
 *   - `unhandledRejection` 默认同样会弹窗
 *
 * 有这一层，漏掉的那些至少不会打断用户。真正的 bug 仍然会进日志。
 */
process.on('uncaughtException', (err: Error) => {
  const code = (err as NodeJS.ErrnoException).code;
  /*
   * 网络类错误降级成一行日志。
   *
   * 这类错误在局域网投送里天天发生（设备关机、切 App、Wi-Fi 抖动），
   * 打全栈会把日志刷满，真出问题时反而找不到。
   */
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT') {
    console.log(`[main] 网络错误已忽略（${code}）: ${err.message}`);
    return;
  }
  console.error('[main] 未捕获异常:', err);
});

process.on('unhandledRejection', (reason: unknown) => {
  /*
   * Promise 未处理同样只记日志。
   *
   * 投送链路里有大量 fire-and-forget 的异步调用（`void xxx()`），
   * 设备一断开就会有 rejection。让它弹窗等于「电视关机 = 应用报错」。
   */
  const err = reason instanceof Error ? reason : new Error(String(reason));
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT') {
    console.log(`[main] 网络 rejection 已忽略（${code}）: ${err.message}`);
    return;
  }
  console.error('[main] 未处理的 Promise rejection:', err);
});

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
} else {
  let mainWindow: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let bff: BffHandle | null = null;
  let quitting = false;

  const showMainWindow = (): void => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  };

  app.on('second-instance', () => {
    // 主窗口可能已被关闭（比如之前退出流程中断），此时只 show 是没用的。
    if (mainWindow && !mainWindow.isDestroyed()) showMainWindow();
    else openMainWindow();
  });

  /** 配置变了之后的统一收尾：同步歌词窗口、刷新任务栏预览、广播给所有窗口。 */
  const applyConfigChanged = (config: DesktopConfig): void => {
    syncDesktopLyric(config);
    syncTaskbarPreview(config);
    setTrayMenuConfig(config);
    // 开关一变就立刻启停组播监听，不需要重启应用。
    setDlnaEnabled(config.dlnaEnabled);
    // MiPlay 开关走同一套闸门：关掉时所有通道返回空值，活跃会话停掉
    setMiPlayEnabled(config.miplayEnabled);
    // OBS 叠加层：开关或端口变化时启停/重启本机 HTTP 服务。
    syncOverlayServer(config.obsOverlay, config.obsOverlayPort);
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('lyric:prefs', config);
    }
  };

  const ensureTray = (): void => {
    // macOS 遵循平台习惯：关窗不退出，靠 Dock/activate 重开，不做托盘。
    if (tray || process.platform === 'darwin') return;
    const created = new Tray(appIcon);
    tray = created;
    created.setToolTip(APP_NAME);
    created.on('click', () => {
      // 菜单开着时左键托盘先收起菜单，不把主窗口叫起来（对齐系统托盘行为）。
      if (isTrayMenuOpen()) {
        hideTrayMenu();
        return;
      }
      showMainWindow();
    });
    // 右键弹出自绘菜单窗口：定位、失焦关闭都对齐系统菜单，但外观可自定义。
    created.on('right-click', () => showTrayMenu());
    initTrayMenu(created);
    setTrayMenuConfig(getConfig());
  };

  const openMainWindow = (): void => {
    if (!bff) return;
    mainWindow = createMainWindow();
    // 任务栏缩略图预览：仅 Windows 生效，非 Windows 内部直接返回。
    initTaskbarPreview(mainWindow, {
      enabled: getConfig().taskbarPreview,
      onCommand: (command) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          logTaskbarPreview(`SEND ${command}`);
          mainWindow.webContents.send('taskbar-preview:command', command);
        } else {
          logTaskbarPreview(`SEND skipped ${command}`);
        }
      },
    });
    mainWindow.on('close', (event) => {
      // 「关闭窗口时收进托盘」：拦截关闭，只隐藏窗口，播放/下载不中断。
      if (quitting || process.platform === 'darwin') return;
      if (!getConfig().closeToTray) return;
      event.preventDefault();
      mainWindow?.hide();
    });
    mainWindow.on('closed', () => {
      disposeTaskbarPreview();
      mainWindow = null;
      // 不收托盘的模式下关窗即退出：把歌词窗口与弹出播放窗口一起带走，
      // window-all-closed 才会触发。
      if (!quitting && !getConfig().closeToTray) {
        closeDesktopLyric();
        closeNowPlayingWindow();
      }
    });
    ensureTray();
  };

  app.whenReady().then(async () => {
    app.setAppUserModelId(APP_ID);
    // macOS：显式设置应用图标。系统媒体面板（控制中心 Now Playing）的角标取自应用图标，
    // dev 模式下没有走打包配置，不设置会显示成空白占位图。
    if (process.platform === 'darwin') app.dock?.setIcon(macAppIcon);
    // dev 时协议层把静态请求转发给 Vite，生产时直接读 out/renderer；
    // 页面本身两边都从 sakura://app 加载，不再有 origin / CSP 差异。
    const devServerUrl = process.env.ELECTRON_RENDERER_URL?.replace(/\/+$/, '') ?? null;
    // 本地数据库：离线索引与 meta 响应缓存都在这里。必须赶在 BFF 起来
    // 之前初始化，否则首个 /api 或 /offline 请求会拿到未初始化的连接。
    try {
      initDatabase(app.getPath('userData'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      dialog.showErrorBox('Sakura Music 启动失败', `本地数据库无法初始化：${message}`);
      app.quit();
      return;
    }

    // 只删上次异常退出留下的 .part/.tmp，不参与窗口创建。
    // 但这一步要对 audio/cover 两个缓存目录做同步 readdirSync（实测 500 + 3300
    // 个文件约 60ms），排在窗口出现前会直接拖慢「双击到首屏」，所以压到首帧之后。
    setTimeout(cleanupTempFiles, 3000);
    // 用户可能手动删过下载文件：后台分批校验一次，不挡首屏。
    setImmediate(pruneMissingFiles);
    installMenu();
    registerIpc({ getMainWindow: () => mainWindow, onConfigChanged: applyConfigChanged });
    // 局域网投放：SSDP / mDNS 只能在客户端侧做（组播不跨公网），所以这部分完全在主进程里。
    // 每套协议各自注册：没有上层总闸，全关就是彻底停用，任一开启就只启那一套。
    registerDlnaIpc(getConfig().dlnaEnabled);
    registerMiPlayIpc(getConfig().miplayEnabled);
    syncOverlayServer(getConfig().obsOverlay, getConfig().obsOverlayPort);

    try {
      bff = await startBff({ dev: devServerUrl !== null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      dialog.showErrorBox(
        'Sakura Music 启动失败',
        `本地服务无法启动：${message}\n\n` +
          (message.includes('EADDRINUSE')
            ? '端口被占用，通常说明已有一个 Sakura Music 实例在运行。请先关闭它再试。'
            : '请重启应用；若问题持续，请查看日志。'),
      );
      app.quit();
      return;
    }

    // 协议 handler 必须先注册，窗口 loadURL 才会命中。
    registerAppProtocol({
      rendererRoot: join(__dirname, '../renderer'),
      devServerUrl,
      bffUrl: bff.url,
      secret: bff.secret,
    });

    openMainWindow();

    // 桌面歌词：跟上次开关状态恢复；主窗口收进托盘后歌词继续显示。
    syncDesktopLyric(getConfig());

    // 弹出式播放窗口：点封面/弹出按钮时建，全生命周期惰性。
    initNowPlayingWindow({ getMainWindow: () => mainWindow });

    app.on('activate', () => {
      // 歌词窗口不算数：Dock 点一下要把主窗口找回来。
      if (!mainWindow) openMainWindow();
    });
  });

  app.on('before-quit', () => {
    if (quitting) return;
    quitting = true;
    // 托盘菜单窗口是 closable: false，会和 app.quit() 的关闭请求打架，
    // 必须显式销毁，否则进程退不掉、托盘图标一直留着。
    destroyTrayMenu();
    // 先停本地服务再收数据库，避免退出途中的请求打到已关闭的连接。
    if (bff) void bff.close().finally(closeDatabase);
    else closeDatabase();
  });

  // 兜底：任何退出路径都要释放 SQLite 句柄并 checkpoint WAL。
  app.on('will-quit', closeDatabase);
  // 关掉 SSDP 的组播监听，别在退出时留着一个占着 1900 端口的 socket。
  app.on('will-quit', disposeDlna);
  app.on('will-quit', disposeMiPlay);
  app.on('will-quit', closeOverlayServer);

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
