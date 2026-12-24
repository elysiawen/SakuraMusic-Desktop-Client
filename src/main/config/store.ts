import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { app } from 'electron';
import type { DesktopConfig, WindowBounds } from '@shared/ipc';
import { defaultOverlayConfig, sanitizeOverlayConfig } from '@shared/overlay';
import { getKv, setKv } from '../db/kv';
import { normalizeBaseUrl } from './url';

/**
 * 桌面端配置：服务器地址、TLS 开关、设备标识、缓存/下载位置。
 * 存在 SQLite 的 kv 表（一行 JSON），读写前后同样逐字段清洗。
 * 必须在 initDatabase() 之后调用。
 */

const CONFIG_KEY = 'config';

let cached: DesktopConfig | null = null;

export function defaultDownloadDir(): string {
  return join(app.getPath('userData'), 'downloads');
}

function platformLabel(): string {
  if (process.platform === 'darwin') return 'macOS';
  if (process.platform === 'win32') return 'Windows';
  return 'Linux';
}

function defaultConfig(): DesktopConfig {
  return {
    baseUrl: '',
    allowInvalidCert: false,
    deviceId: randomUUID(),
    deviceName: `${hostname()} · ${platformLabel()}`.slice(0, 40),
    closeToTray: true,
    /*
     * 局域网投放：每个协议一个开关，没有独立的总闸。
     * `lanEnabled` 是聚合值，由子开关推导出来，不单独持久化——
     * 用户只需要理解「这个协议开不开」，不必再理解一层总闸。
     */
    lanEnabled: false,
    dlnaEnabled: false,
    miplayEnabled: false,
    audioCacheMb: 1024,
    coverCacheMb: 128,
    lyricCacheDays: 30,
    metaCacheDays: 7,
    downloadDir: defaultDownloadDir(),
    desktopLyric: false,
    lyricLocked: false,
    lyricFontSize: 32,
    lyricColor: '#ffffff',
    // 默认跟随主题：歌词颜色与标题栏配色保持一致。
    lyricFollowTheme: true,
    lyricOpacity: 1,
    // 默认「显现」：没唱到的字透明，唱到才出现。
    lyricWordMode: 'reveal',
    lyricShowTrans: true,
    // 默认单行：只显示当前句，和其它桌面歌词工具的默认表现一致。
    lyricTwoLine: false,
    lyricX: null,
    lyricY: null,
    mainWindowBounds: null,
    mainWindowMaximized: false,
    nowPlayingBounds: null,
    taskbarPreview: true,
    // OBS 叠加层默认关闭：只给需要直播叠加的用户按需开启。
    obsOverlay: false,
    obsOverlayPort: 17890,
    obsOverlayConfig: defaultOverlayConfig(),
    // 默认没有背景图：新装用户看到的就是干净的白底/深色底。
    wallpaperFile: null,
    // 给一点模糊和遮罩：用户随手选一张照片也不至于让文字糊成一片。
    wallpaperBlur: 24,
    wallpaperOpacity: 1,
    wallpaperDim: 0.35,
    // 侧边栏 / 播放条各自独立；null = 用主题默认值。
    sidebarBlur: null,
    // null = 默认：没背景图时实心，有背景图时 0.62。
    sidebarOpacity: null,
    playerBarBlur: null,
    // 0.84 是原来的写死值，保持默认观感不变。
    playerBarOpacity: 0.84,
  };
}

function sanitize(input: Partial<DesktopConfig> | null | undefined): DesktopConfig {
  const fallback = defaultConfig();
  const raw = input ?? {};

  let baseUrl = '';
  try {
    baseUrl = normalizeBaseUrl(String(raw.baseUrl ?? ''));
  } catch {
    baseUrl = '';
  }

  const deviceId = String(raw.deviceId ?? '').trim();
  const deviceName = String(raw.deviceName ?? '').trim().slice(0, 40);
  const downloadDir = String(raw.downloadDir ?? '').trim();
  const audioCacheMb = Number(raw.audioCacheMb);
  const coverCacheMb = Number(raw.coverCacheMb);
  const lyricCacheDays = Number(raw.lyricCacheDays);
  const metaCacheDays = Number(raw.metaCacheDays);

  // 缓存额度允许 0（不缓存）与 -1（不限），其余按 0–102400 MB 收敛。
  const cacheMb = (value: number, fallback: number): number => {
    if (value === -1) return -1;
    return Number.isFinite(value)
      ? Math.min(102400, Math.max(0, Math.round(value)))
      : fallback;
  };
  // 保留天数允许 -1（永久），其余至少 1 天。
  const retentionDays = (value: number, fallback: number): number => {
    if (value === -1) return -1;
    return Number.isFinite(value) ? Math.min(3650, Math.max(1, Math.round(value))) : fallback;
  };
  /**
   * 模糊半径：0–64px。
   *
   * `null` / `undefined` 要保留成 null（表示「跟随主题」），
   * 不能像其它数值字段那样回落到默认值——那会让「跟随主题」变成一个
   * 永远固定在 22px 的死值，明暗切换时不再变化。
   */
  const blurValue = (value: unknown): number | null => {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? Math.min(64, Math.max(0, Math.round(num))) : null;
  };

  const lyricFontSize = Number(raw.lyricFontSize);
  const lyricColor = String(raw.lyricColor ?? '');
  const lyricOpacity = Number(raw.lyricOpacity);
  const position = (value: unknown): number | null => {
    // null 表示「还没摆过位置」，不能落成 0——否则歌词窗口会跑到屏幕左上角。
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? Math.round(num) : null;
  };
  const bounds = (value: unknown): WindowBounds | null => {
    // 配置可能被手改/损坏：只接受能还原出正常窗口的整数几何，
    // 否则退回默认尺寸（屏幕收敛在创建窗口时做）。
    if (!value || typeof value !== 'object') return null;
    const raw = value as Partial<WindowBounds>;
    const nums = [raw.x, raw.y, raw.width, raw.height];
    if (!nums.every((v): v is number => typeof v === 'number' && Number.isFinite(v))) return null;
    const [x, y, width, height] = nums as number[];
    if (width < 320 || height < 240 || width > 20000 || height > 20000) return null;
    if (Math.abs(x) > 100000 || Math.abs(y) > 100000) return null;
    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
  };

  return {
    baseUrl,
    allowInvalidCert: raw.allowInvalidCert === true,
    deviceId: deviceId.length >= 8 && deviceId.length <= 64 ? deviceId : fallback.deviceId,
    deviceName: deviceName || fallback.deviceName,
    closeToTray: raw.closeToTray !== false,
    // 每个协议各自独立；`lanEnabled` 只是「有没有任何一个协议开着」的聚合，
    // 用来给主进程一个统一的总闸判断，不写进配置文件。
    dlnaEnabled: raw.dlnaEnabled === true,
    miplayEnabled: raw.miplayEnabled === true,
    lanEnabled: raw.dlnaEnabled === true || raw.miplayEnabled === true,
    audioCacheMb: cacheMb(audioCacheMb, fallback.audioCacheMb),
    coverCacheMb: cacheMb(coverCacheMb, fallback.coverCacheMb),
    lyricCacheDays: retentionDays(lyricCacheDays, fallback.lyricCacheDays),
    metaCacheDays: retentionDays(metaCacheDays, fallback.metaCacheDays),
    downloadDir: downloadDir || fallback.downloadDir,
    desktopLyric: raw.desktopLyric === true,
    lyricLocked: raw.lyricLocked === true,
    lyricFontSize: Number.isFinite(lyricFontSize)
      ? Math.min(50, Math.max(16, Math.round(lyricFontSize)))
      : fallback.lyricFontSize,
    lyricColor: /^#[0-9a-f]{6}$/i.test(lyricColor) ? lyricColor : fallback.lyricColor,
    // 老配置里没有这个字段时按「跟随主题」处理；显式 false 才保留手动颜色。
    lyricFollowTheme:
      typeof raw.lyricFollowTheme === 'boolean'
        ? raw.lyricFollowTheme
        : fallback.lyricFollowTheme,
    // 太低的透明度基本等于看不见，下限收到 0.2；按 1% 取整，避免出现 0.333333 这类值。
    lyricOpacity: Number.isFinite(lyricOpacity)
      ? Math.round(Math.min(1, Math.max(0.2, lyricOpacity)) * 100) / 100
      : fallback.lyricOpacity,
    lyricWordMode:
      raw.lyricWordMode === 'dim' || raw.lyricWordMode === 'reveal'
        ? raw.lyricWordMode
        : fallback.lyricWordMode,
    lyricShowTrans: raw.lyricShowTrans !== false,
    lyricTwoLine: raw.lyricTwoLine === true,
    lyricX: position(raw.lyricX),
    lyricY: position(raw.lyricY),
    mainWindowBounds: bounds(raw.mainWindowBounds),
    mainWindowMaximized: raw.mainWindowMaximized === true,
    nowPlayingBounds: bounds(raw.nowPlayingBounds),
    // 缺省为开：配置记录里没这个字段时也要默认启用。
    taskbarPreview: raw.taskbarPreview !== false,
    obsOverlay: raw.obsOverlay === true,
    // 端口收敛到 1025–65535：1024 及以下是系统/特权端口，随机值回落到默认端口。
    obsOverlayPort: (() => {
      const port = Number(raw.obsOverlayPort);
      return Number.isInteger(port) && port >= 1025 && port <= 65535
        ? port
        : fallback.obsOverlayPort;
    })(),
    obsOverlayConfig: sanitizeOverlayConfig(raw.obsOverlayConfig),
    /*
     * 背景图文件名：只收单层文件名。
     *
     * 配置是可以被手改的 JSON，如果这里放行 `../` 或盘符，协议层就会变成
     * 任意文件读取的入口。真正的收敛在 `resolveWallpaperPath` 里又做了一遍
     * （那道才是安全边界），这里只是不让脏值进配置文件。
     */
    wallpaperFile: /^[0-9a-f]{8,64}\.(png|jpe?g|webp|gif|avif)$/i.test(
      String(raw.wallpaperFile ?? ''),
    )
      ? String(raw.wallpaperFile)
      : null,
    // 模糊上限 64px：再高就看不出是图片了，而且大半径滤镜会明显掉帧。
    wallpaperBlur: Number.isFinite(Number(raw.wallpaperBlur))
      ? Math.min(64, Math.max(0, Math.round(Number(raw.wallpaperBlur))))
      : fallback.wallpaperBlur,
    wallpaperOpacity: Number.isFinite(Number(raw.wallpaperOpacity))
      ? Math.round(Math.min(1, Math.max(0.1, Number(raw.wallpaperOpacity))) * 100) / 100
      : fallback.wallpaperOpacity,
    wallpaperDim: Number.isFinite(Number(raw.wallpaperDim))
      ? Math.round(Math.min(1, Math.max(0, Number(raw.wallpaperDim))) * 100) / 100
      : fallback.wallpaperDim,
    /*
     * 侧边栏 / 播放条的独立模糊。
     *
     * null 表示「没调过」，用主题默认值。必须区分「没设过」和「设成 0」
     * ——0 是合法值（完全不模糊，追求极致性能或纯色观感的用户会这么选），
     * 不能和 null 混成同一个。
     */
    sidebarBlur: blurValue(raw.sidebarBlur),
    playerBarBlur: blurValue(raw.playerBarBlur),
    // 侧边栏透明度：null 保留「随背景图变」的默认行为。
    sidebarOpacity:
      raw.sidebarOpacity === null || raw.sidebarOpacity === undefined
        ? null
        : Number.isFinite(Number(raw.sidebarOpacity))
          ? Math.round(Math.min(1, Math.max(0, Number(raw.sidebarOpacity))) * 100) / 100
          : null,
    // 下限 0.3：再低控制键就压不住背景了。
    playerBarOpacity: Number.isFinite(Number(raw.playerBarOpacity))
      ? Math.round(Math.min(1, Math.max(0.3, Number(raw.playerBarOpacity))) * 100) / 100
      : fallback.playerBarOpacity,
  };
}

function persist(config: DesktopConfig): void {
  setKv(CONFIG_KEY, JSON.stringify(config));
}

export function getConfig(): DesktopConfig {
  if (cached) return cached;

  const raw = getKv(CONFIG_KEY);
  if (!raw) {
    cached = defaultConfig();
    persist(cached);
    return cached;
  }

  try {
    cached = sanitize(JSON.parse(raw) as Partial<DesktopConfig>);
  } catch {
    // 记录损坏时退回默认值（会生成新的设备 id），再写回一份干净的。
    cached = defaultConfig();
  }
  persist(cached);
  return cached;
}

export function saveConfig(patch: Partial<DesktopConfig>): DesktopConfig {
  // 只把真正给了值的字段合并进来：`config:update` 会把未提供的字段解构成 undefined，
  // 直接展开会把已有配置（比如 desktopLyric）覆盖成默认值。
  const defined = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as Partial<DesktopConfig>;
  const next = sanitize({ ...getConfig(), ...defined });
  cached = next;
  persist(next);
  return next;
}

export function saveServer(input: { baseUrl: string; allowInvalidCert: boolean }): DesktopConfig {
  return saveConfig({
    baseUrl: normalizeBaseUrl(input.baseUrl),
    allowInvalidCert: input.allowInvalidCert === true,
  });
}

export function clearServer(): DesktopConfig {
  return saveConfig({ baseUrl: '', allowInvalidCert: false });
}
