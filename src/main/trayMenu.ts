import { BrowserWindow, screen, type Tray } from 'electron';
import { join } from 'node:path';
import type { DesktopConfig, TrayMenuState } from '@shared/ipc';
import { APP_ENTRY } from './protocol';

/**
 * 自绘托盘菜单。
 *
 * 窗口尺寸与卡片完全一致（不留阴影留白），不铺满整个显示器。
 * 关闭交给窗口失焦（`blur`）与 Esc，行为对齐系统右键菜单：点别处即收起。
 * 定位对齐系统托盘右键菜单：贴着托盘图标所在的任务栏边缘弹出（底部任务栏时
 * 卡片底边紧贴任务栏上沿），水平右对齐图标，空间不足时翻到另一侧。
 *
 * 播放快照由主窗口推到主进程缓存，菜单窗口打开时拉取一帧并订阅后续推送；
 * 动作走 `tray:command`，由 ipc 层统一 dispatch（播放控制转主窗口，歌词开关/退出主进程直处理）。
 *
 * 防闪烁：窗口首次 show 之后「永不 hide」，收起只把 opacity 置 0 并忽略鼠标，
 * 渲染表面始终存活。否则 hide() 会让 Chromium 丢弃表面，再次 show() 重建表面
 * 时会出现一帧空帧（第二次及以后右键时那一下闪烁）。
 */

/** 卡片宽度（DIP），与渲染端一致；窗口与卡片同尺寸，不留阴影留白。 */
const CARD_WIDTH = 284;
/** 首次加载前的占位高度，渲染端测量后会被准确值覆盖。 */
const ESTIMATED_HEIGHT = 420;
/** 收起时把窗口扔到屏幕外的坐标，避免 opacity 切换瞬间在原位露一帧。 */
const OFFSCREEN = -30000;

let tray: Tray | null = null;
let menuWindow: BrowserWindow | null = null;
let lastState: TrayMenuState | null = null;
/** 菜单当前是否呈现给用户（窗口本身恒可见，用此状态区分显隐）。 */
let menuShown = false;
/** 首次加载尚未拿到尺寸：先定位好但不显示，等 report-size 到来再 reveal。 */
let pendingShow = false;
/** show 的瞬间系统可能先派发一次 blur，用时间窗忽略。 */
let suppressBlurUntil = 0;
/** 右键点击瞬间捕获的光标锚点，后续所有定位都用它，不受加载延迟/鼠标移动影响。 */
let anchorPoint: { x: number; y: number } | null = null;

function current(): BrowserWindow | null {
  return menuWindow && !menuWindow.isDestroyed() ? menuWindow : null;
}

export function isTrayMenuOpen(): boolean {
  return menuShown;
}

/** 显示窗口内容（窗口可能已 show 过，这里只恢复可见性与焦点）。 */
function reveal(win: BrowserWindow): void {
  const firstShow = !win.isVisible();
  win.setIgnoreMouseEvents(false);
  if (firstShow) {
    // 首次 show：Windows 可能在 show() 时重排窗口，覆盖掉之前 setBounds 的位置，
    // 所以 show 之后再定位一次才能钉到锚点；初始位置在屏幕外，两者在同一帧完成，
    // 用户看不到中间帧。
    suppressBlurUntil = Date.now() + 250;
    win.show();
    positionWindow(win);
  } else {
    // 已存在：先定位到锚点再恢复可见，避免在旧位置露一帧。
    positionWindow(win);
    win.setOpacity(1);
  }
  win.focus();
  menuShown = true;
  if (lastState && !win.webContents.isLoading()) win.webContents.send('tray:state', lastState);
}

/** 把卡片尺寸（渲染端上报）落到窗口上，并按托盘图标重新定位；首次顺带显示。 */
export function applyTrayWindowSize(width: number, height: number): void {
  const win = current();
  if (!win) return;
  const w = Math.max(CARD_WIDTH, Math.round(width));
  const h = Math.max(120, Math.round(height));
  // 窗口此时还在屏幕外，Windows 上 setSize 对屏幕外窗口会静默失效（尺寸不变），
  // 必须用 setBounds 才能真正改尺寸，否则窗口会一直停在初始占位高度。
  const [curW, curH] = win.getSize();
  if (curW !== w || curH !== h) {
    const { x, y } = win.getBounds();
    win.setBounds({ x, y, width: w, height: h });
  }
  positionWindow(win);
  if (pendingShow) {
    pendingShow = false;
    reveal(win);
  }
}

/** 托盘图标在屏幕上的矩形（DIP）；取不到时返回 null，退化用光标锚点定位。 */
function trayIconBounds(): { x: number; y: number; width: number; height: number } | null {
  if (!tray || tray.isDestroyed()) return null;
  try {
    const bounds = tray.getBounds();
    if (bounds && bounds.width > 0 && bounds.height > 0) return bounds;
  } catch {
    // 个别环境可能抛错，忽略后走光标兜底。
  }
  return null;
}

function positionWindow(win: BrowserWindow): void {
  // 窗口与卡片同尺寸，窗口边缘就是卡片边缘。
  const [w, h] = win.getSize();
  const icon = trayIconBounds();
  // 退化时用右键瞬间捕获的锚点（再退化取实时光标）。
  const pt = anchorPoint ?? screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(icon ? { x: icon.x, y: icon.y } : pt);
  const wa = display.workArea;
  const waRight = wa.x + wa.width;
  const waBottom = wa.y + wa.height;

  let x: number;
  let y: number;

  if (!icon) {
    // 退化：窗口右下角对齐光标，尽量贴近托盘。
    x = pt.x - w;
    y = pt.y - h;
  } else {
    const cx = icon.x + icon.width / 2;
    const cy = icon.y + icon.height / 2;
    if (cy >= waBottom) {
      // 任务栏在底部：底边紧贴任务栏上沿（工作区底），水平右对齐图标。
      y = waBottom - h;
      x = icon.x + icon.width - w;
    } else if (cy < wa.y) {
      // 任务栏在顶部：顶边紧贴任务栏下沿。
      y = wa.y;
      x = icon.x + icon.width - w;
    } else if (cx >= waRight) {
      // 任务栏在右侧：右边缘紧贴任务栏左沿，垂直居中对齐图标。
      x = waRight - w;
      y = cy - h / 2;
    } else if (cx < wa.x) {
      // 任务栏在左侧。
      x = wa.x;
      y = cy - h / 2;
    } else {
      // 自动隐藏任务栏或浮动托盘：优先贴在图标上方，放不下再翻到下方。
      x = icon.x + icon.width - w;
      y = icon.y - h;
      if (y < wa.y) y = icon.y + icon.height;
    }
  }

  // 夹进工作区，保证完整可见。
  x = Math.min(Math.max(x, wa.x), waRight - w);
  y = Math.min(Math.max(y, wa.y), waBottom - h);

  win.setBounds({ x: Math.round(x), y: Math.round(y), width: w, height: h });
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: CARD_WIDTH,
    height: ESTIMATED_HEIGHT,
    // 初始扔到屏幕外：未指定 x/y 时 Windows 会居中，先放外面避免 show 瞬间露在中间。
    x: OFFSCREEN,
    y: OFFSCREEN,
    show: false,
    frame: false,
    transparent: true,
    // 不要系统阴影：菜单与系统托盘菜单一样是纯卡片贴边，带阴影会显得浮空。
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  // 失焦即收起：对齐系统菜单「点别处关闭」。窗口内交互不会触发 blur。
  win.on('blur', () => {
    if (!menuShown) return;
    if (Date.now() < suppressBlurUntil) return;
    hideTrayMenu();
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (url !== APP_ENTRY && !url.startsWith(`${APP_ENTRY}?`)) event.preventDefault();
  });

  // 置顶级别高于普通窗口，避免被其它应用盖住；又低于全屏独占，不抢游戏画面。
  win.setAlwaysOnTop(true, 'screen-saver');

  return win;
}

/** 显示菜单；已显示则收起（单击切换）。 */
export function showTrayMenu(): void {
  if (!tray || tray.isDestroyed()) return;
  // 在右键触发的瞬间钉住光标位置，后续定位一律用它，与加载延迟/鼠标移动无关。
  anchorPoint = screen.getCursorScreenPoint();
  if (menuShown) {
    hideTrayMenu();
    return;
  }
  let win = current();
  const firstLoad = !win;
  if (!win) {
    win = createWindow();
    menuWindow = win;
    void win.loadURL(`${APP_ENTRY}?window=tray`);
  }
  // 先定位好位置（窗口此时可能 opacity 为 0，移动不会被看到）。
  positionWindow(win);
  if (firstLoad || win.webContents.isLoading()) {
    // 等渲染端上报卡片尺寸后再显示，避免占位高度造成的空白/闪烁。
    pendingShow = true;
    return;
  }
  reveal(win);
}

/**
 * 收起菜单：不 hide 窗口（否则渲染表面会被丢弃，下次显示闪一帧），
 * 而是移到屏幕外 + opacity 置 0 + 忽略鼠标 + 释放焦点。
 */
export function hideTrayMenu(): void {
  pendingShow = false;
  anchorPoint = null;
  if (!menuShown) return;
  menuShown = false;
  const win = current();
  if (!win) return;
  const [w, h] = win.getSize();
  // 先移到屏幕外再透明：避免 opacity 从 1 到 0 的那一帧在原位可见。
  win.setBounds({ x: OFFSCREEN, y: OFFSCREEN, width: w, height: h });
  win.setOpacity(0);
  win.setIgnoreMouseEvents(true);
  // 释放焦点，让焦点回到用户之前的窗口（通常是主窗口）。
  win.blur();
}

/**
 * 退出流程里强制销毁菜单窗口。
 *
 * 窗口为了防误关设了 `closable: false`，Windows 上 app.quit() 发出的关闭请求
 * 也会被它吞掉，导致「点退出后托盘还在、进程不退出」。destroy() 不经过
 * WM_CLOSE，可以确保退出时一定被回收。
 */
export function destroyTrayMenu(): void {
  pendingShow = false;
  menuShown = false;
  anchorPoint = null;
  if (menuWindow && !menuWindow.isDestroyed()) menuWindow.destroy();
  menuWindow = null;
}

/** 绑定托盘实例（动作分发在 ipc 层，这里不需要）。 */
export function initTrayMenu(target: Tray): void {
  tray = target;
}

/** 主窗口推来的播放快照：缓存一帧，并实时转给开着的菜单窗口。 */
export function pushTrayMenuState(state: TrayMenuState): void {
  lastState = state;
  const win = current();
  if (win && menuShown && !win.webContents.isLoading()) {
    win.webContents.send('tray:state', state);
  }
}

/** 配置变化：菜单窗口自己订阅 lyric:prefs，这里仅缓存兜底。 */
export function setTrayMenuConfig(config: DesktopConfig): void {
  void config;
}

export function getTrayMenuState(): TrayMenuState | null {
  return lastState;
}
