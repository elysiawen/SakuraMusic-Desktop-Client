import { BrowserWindow, screen } from 'electron';
import { join } from 'node:path';
import type { DesktopConfig, DesktopLyricState } from '@shared/ipc';
import { getConfig, saveConfig } from './config/store';
import { APP_ENTRY } from './protocol';

/**
 * 桌面歌词窗口：无边框透明置顶条。
 *
 * 状态走向是单向的：主窗口把「歌词行 + 位置 + 时间戳」推给主进程，
 * 这里缓存一帧并转发给歌词窗口，歌词窗口本地按时间戳自走，
 * 只有换行 / 拖动进度 / 暂停恢复时才会有新快照，IPC 流量很小。
 */

const WIDTH = 820;
/** 够放「大号字 + 译文」，字号调到最大（50px）时也不会被窗口裁掉。 */
const HEIGHT = 160;
/** 双行模式多放一行，同时给悬停工具条留出空间。 */
const HEIGHT_TWO_LINE = 214;

function windowHeight(config: DesktopConfig): number {
  return config.lyricTwoLine ? HEIGHT_TWO_LINE : HEIGHT;
}

let lyricWindow: BrowserWindow | null = null;
let lastState: DesktopLyricState | null = null;
/**
 * 拖动起点（窗口位置）。
 * 位移来自渲染端的 pointermove.movementX/Y，单位是 CSS 像素，和窗口定位的
 * DIP 恒等；不再使用 screenX/screenY 或系统光标坐标，避免 Windows 高缩放下
 * 两套坐标空间不一致导致窗口越拖越偏。
 */
let dragOrigin: { x: number; y: number } | null = null;
/** 锁定状态缓存：穿透后光标坐标仍然可读，但不应再显示悬停框。 */
let locked = false;
let hovered = false;
let hoverTimer: NodeJS.Timeout | null = null;
/** 当前窗口是否处于鼠标穿透（只在状态变化时调用 API）。 */
let mousePassthrough = false;
/**
 * 刚锁定时光标可能还停在歌词上：等它离开一次再允许显示「解锁」浮标，
 * 否则点完锁定会被立刻弹出的解锁按钮挡在光标下面。
 */
let suppressHover = false;
/**
 * 锁定态「解锁」按钮在窗口内的矩形（CSS px）。
 *
 * 锁定后整窗保持鼠标穿透，只有光标落进这块区域时才临时放开，
 * 这样歌词下面其它窗口照常可以点击，解锁按钮也能点。
 */
let unlockArea: { x: number; y: number; width: number; height: number } | null = null;

/** 渲染端上报解锁按钮矩形；null / 非法值表示按钮不可见。 */
export function setLyricUnlockArea(rect: unknown): void {
  const value = rect as Partial<{ x: number; y: number; width: number; height: number }> | null;
  if (
    !value ||
    !Number.isFinite(value.x) ||
    !Number.isFinite(value.y) ||
    !Number.isFinite(value.width) ||
    !Number.isFinite(value.height) ||
    (value.width as number) <= 0 ||
    (value.height as number) <= 0
  ) {
    unlockArea = null;
    return;
  }
  unlockArea = {
    x: value.x as number,
    y: value.y as number,
    width: value.width as number,
    height: value.height as number,
  };
}

/** 所有窗口共用固定 origin；副窗口靠 ?window= 决定挂哪个根组件。 */
const entryUrl = `${APP_ENTRY}?window=lyric`;

function stopHoverWatch(): void {
  if (!hoverTimer) return;
  clearInterval(hoverTimer);
  hoverTimer = null;
}

function setPassthrough(win: BrowserWindow, value: boolean): void {
  if (mousePassthrough === value) return;
  mousePassthrough = value;
  win.setIgnoreMouseEvents(value);
}

/**
 * 监听光标是否停在歌词窗口内。
 *
 * 不能用页面的 mouseenter：拖动时指针事件由拖动逻辑接管；锁定后窗口默认
 * 鼠标穿透，页面根本收不到指针事件。这里直接按屏幕坐标判断，80ms 一次。
 *
 * 锁定状态下只有光标落在「解锁」按钮矩形内时才放开穿透，
 * 其余区域（包括歌词文字）保持穿透，不挡下面的窗口。
 */
function startHoverWatch(win: BrowserWindow): void {
  stopHoverWatch();
  hovered = false;
  hoverTimer = setInterval(() => {
    if (win.isDestroyed()) {
      stopHoverWatch();
      return;
    }
    if (!win.isVisible()) return;
    const point = screen.getCursorScreenPoint();
    const area = win.getBounds();
    let inside =
      point.x >= area.x &&
      point.x < area.x + area.width &&
      point.y >= area.y &&
      point.y < area.y + area.height;
    if (suppressHover) {
      // 锁定后光标还没离开过：不算悬停，穿透保持开启。
      if (!inside) suppressHover = false;
      else inside = false;
    }
    const overUnlock =
      locked &&
      unlockArea !== null &&
      point.x >= area.x + unlockArea.x &&
      point.x < area.x + unlockArea.x + unlockArea.width &&
      point.y >= area.y + unlockArea.y &&
      point.y < area.y + unlockArea.y + unlockArea.height;
    if (locked) setPassthrough(win, !overUnlock);
    if (inside === hovered) return;
    hovered = inside;
    // 光标离开就清掉解锁按钮矩形：渲染端若没来得及上报 null（崩溃/重载），
    // 也不会留下一块「锁定时不可穿透」的僵尸区域。
    if (!inside) unlockArea = null;
    win.webContents.send('lyric:hover', inside);
  }, 80);
}

export function getLyricState(): DesktopLyricState | null {
  return lastState;
}

export function pushLyricState(state: DesktopLyricState): void {
  lastState = state;
  if (lyricWindow && !lyricWindow.isDestroyed()) {
    lyricWindow.webContents.send('lyric:state', state);
  }
}

export function closeDesktopLyric(): void {
  lyricWindow?.close();
}

/**
 * 歌词窗口拖动。
 *
 * 不用 `-webkit-app-region: drag`：拖拽区属于非客户区，右键会弹出 Windows
 * 原生窗口菜单。改成渲染端上报位移、主进程挪窗口，右键就能完全交给页面处理。
 */
export function beginLyricDrag(): void {
  const win = lyricWindow;
  if (!win || win.isDestroyed()) return;
  const [x, y] = win.getPosition();
  dragOrigin = { x, y };
}

export function moveLyricDrag(dx: number, dy: number): void {
  const win = lyricWindow;
  if (!win || win.isDestroyed() || !dragOrigin) return;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
  // 单个事件的位移不可能这么大，多半是坐标异常，直接丢掉。
  if (Math.abs(dx) > 5000 || Math.abs(dy) > 5000) return;

  dragOrigin.x += dx;
  dragOrigin.y += dy;

  // 允许像原生窗口一样拖出屏幕一部分，但至少留一条可抓回来的边，
  // 避免歌词被拖到完全看不见的地方。
  const KEEP_WIDTH = 80;
  const KEEP_HEIGHT = 24;
  const height = windowHeight(getConfig());
  const area = screen.getDisplayMatching(win.getBounds()).bounds;
  const x = Math.min(
    Math.max(dragOrigin.x, area.x - WIDTH + KEEP_WIDTH),
    area.x + area.width - KEEP_WIDTH,
  );
  const y = Math.min(
    Math.max(dragOrigin.y, area.y - height + KEEP_HEIGHT),
    area.y + area.height - KEEP_HEIGHT,
  );
  // 夹回屏幕内后同步累加器，避免在边缘继续累加导致回拖时"迟滞"过大。
  dragOrigin.x = x;
  dragOrigin.y = y;
  /*
   * 必须用 setBounds 并显式带上宽高，不能用 setPosition。
   * Electron 在非 100% 缩放下（如 150%）每次 setPosition 都会把窗口宽高各撑大
   * 1 DIP：它用「当前像素尺寸换算回的 DIP」重新设窗口，往返取整逐次累积。
   * 表现为拖动时窗口越拖越大，松手才停。显式给尺寸后每帧都会把尺寸钉回标准值。
   */
  win.setBounds({ x: Math.round(x), y: Math.round(y), width: WIDTH, height });
}

export function endLyricDrag(): void {
  dragOrigin = null;
}

function defaultPosition(height: number): { x: number; y: number } {
  const area = screen.getPrimaryDisplay().workArea;
  return {
    x: Math.round(area.x + (area.width - WIDTH) / 2),
    y: Math.round(area.y + area.height - height - 56),
  };
}

/** 按配置保证歌词窗口「该有就有、该没就没」，并套用锁定（鼠标穿透）状态。 */
export function syncDesktopLyric(config: DesktopConfig): void {
  const wasLocked = locked;
  locked = config.lyricLocked;
  if (!config.desktopLyric) {
    const win = lyricWindow;
    lyricWindow = null;
    stopHoverWatch();
    mousePassthrough = false;
    unlockArea = null;
    win?.close();
    return;
  }

  let created = false;
  const height = windowHeight(config);
  if (!lyricWindow || lyricWindow.isDestroyed()) {
    const pos =
      config.lyricX !== null && config.lyricY !== null
        ? { x: config.lyricX, y: config.lyricY }
        : defaultPosition(height);

    const win = new BrowserWindow({
      width: WIDTH,
      height,
      x: pos.x,
      y: pos.y,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      show: false,
      // 歌词条不需要键盘焦点，避免抢走正在打游戏/打字的窗口焦点。
      focusable: false,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    lyricWindow = win;
    created = true;
    // 新窗口默认接收鼠标事件；锁定状态在下面统一套用。
    mousePassthrough = false;

    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    // 桌面歌词一律不弹右键菜单。
    win.webContents.on('context-menu', (event) => event.preventDefault());

    win.on('closed', () => {
      if (lyricWindow === win) lyricWindow = null;
      dragOrigin = null;
      unlockArea = null;
      stopHoverWatch();
    });

    // 拖动落点后记住位置，下次启动原地出现。
    let moveTimer: NodeJS.Timeout | undefined;
    win.on('move', () => {
      if (moveTimer) clearTimeout(moveTimer);
      moveTimer = setTimeout(() => {
        if (win.isDestroyed()) return;
        const [x, y] = win.getPosition();
        saveConfig({ lyricX: x, lyricY: y });
      }, 500);
    });

    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      win.show();
      startHoverWatch(win);
    });
    void win.loadURL(entryUrl);
  }

  // 单行 / 双行切换时同步窗口高度。默认保持顶边不动；靠近屏幕底部时
  // 以底边为基准向上长，避免窗口下半截被任务栏或屏幕边缘裁掉。
  // 宽度也一并校正：高缩放环境下窗口尺寸可能被系统撑大，这里统一钉回标准值。
  const bounds = lyricWindow.getBounds();
  if (bounds.width !== WIDTH || bounds.height !== height) {
    const area = screen.getDisplayMatching(bounds).workArea;
    const bottom = bounds.y + bounds.height;
    const y = bottom > area.y + area.height ? Math.max(area.y, bottom - height) : bounds.y;
    lyricWindow.setBounds({ x: bounds.x, y, width: WIDTH, height });
  }

  if (locked) {
    // 新窗口 / 刚进入锁定：先恢复穿透并清掉悬停，等光标离开一次再允许弹出解锁浮标。
    if (!wasLocked || created) {
      suppressHover = true;
      hovered = false;
      unlockArea = null;
      setPassthrough(lyricWindow, true);
      if (!lyricWindow.isDestroyed()) lyricWindow.webContents.send('lyric:hover', false);
    }
  } else if (wasLocked || created) {
    // 解锁：恢复交互，悬停状态交给轮询重新判定。
    suppressHover = false;
    unlockArea = null;
    setPassthrough(lyricWindow, false);
  }
}
