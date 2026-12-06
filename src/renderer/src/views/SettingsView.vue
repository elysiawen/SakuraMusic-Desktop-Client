<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  CACHE_KIND_HINT,
  CACHE_KIND_LABEL,
  CACHE_KINDS,
  type CacheKind,
  type CacheStats,
} from '@shared/cache';
import type { AppInfo, DesktopConfig, DesktopConfigPatch } from '@shared/ipc';
import AppIcon from '@/components/common/AppIcon.vue';
import ConfirmDialog from '@/components/common/ConfirmDialog.vue';
import {
  CAPABILITIES,
  CAPABILITY_HINT,
  CAPABILITY_LABEL,
  PLATFORMS,
  QUALITY_LABEL,
  type Capability,
  type Platform,
  type Quality,
} from '@/api/types';
import { useToast } from '@/composables/useToast';
import { useLanProtocols } from '@/stores/lan/registry';
import { useAuthStore } from '@/stores/auth';
import { useOfflineStore, type DownloadQuality } from '@/stores/offline';
import { PLAY_QUALITIES, usePlayerStore, type RouteMode } from '@/stores/player';
import { usePreferencesStore } from '@/stores/preferences';
import { PALETTES, useThemeStore } from '@/stores/theme';
import { useUiStore } from '@/stores/ui';
import { useWallpaperStore } from '@/stores/wallpaper';
import { formatBytes, platformName } from '@/utils/format';

const auth = useAuthStore();
const player = usePlayerStore();
const offline = useOfflineStore();
const preferences = usePreferencesStore();
const theme = useThemeStore();
const wallpaper = useWallpaperStore();
const ui = useUiStore();
const toast = useToast();

const ROUTE_OPTIONS: Array<{ id: RouteMode; label: string }> = [
  { id: 'auto', label: '智能' },
  { id: 'direct', label: '直连' },
  { id: 'proxy', label: '中转' },
];

/** 缓存额度与安卓端同一套档位：0 = 不缓存，-1 = 不限。 */
const AUDIO_CACHE_OPTIONS = [
  { value: 0, label: '不缓存' },
  { value: 256, label: '256 MB' },
  { value: 512, label: '512 MB' },
  { value: 1024, label: '1 GB' },
  { value: 2048, label: '2 GB' },
  { value: 4096, label: '4 GB' },
  { value: 10240, label: '10 GB' },
  { value: -1, label: '不限' },
];

const COVER_CACHE_OPTIONS = [
  { value: 0, label: '不缓存' },
  { value: 64, label: '64 MB' },
  { value: 128, label: '128 MB' },
  { value: 256, label: '256 MB' },
  { value: 512, label: '512 MB' },
  { value: 1024, label: '1 GB' },
  { value: -1, label: '不限' },
];

const LYRIC_TTL_OPTIONS = [
  { value: 7, label: '7 天' },
  { value: 30, label: '30 天' },
  { value: 90, label: '90 天' },
  { value: -1, label: '永久' },
];

const META_TTL_OPTIONS = [
  { value: 1, label: '1 天' },
  { value: 7, label: '7 天' },
  { value: 30, label: '30 天' },
  { value: -1, label: '永久' },
];

/** 歌词颜色预设直接用主题的六套主色，和标题栏配色一一对应。 */
const LYRIC_COLOR_OPTIONS = PALETTES.map((item) => ({ value: item.accent, label: item.name }));

const config = ref<DesktopConfig | null>(null);
const appInfo = ref<AppInfo | null>(null);
const deviceDraft = ref('');
const saving = ref(false);
/** 歌词字号 / 透明度的拖动预览：拖动时不写盘，松手后再提交。 */
const lyricFontDraft = ref<number | null>(null);
const lyricOpacityDraft = ref<number | null>(null);
const lyricFont = computed(() => lyricFontDraft.value ?? config.value?.lyricFontSize ?? 32);
const lyricOpacity = computed(() => lyricOpacityDraft.value ?? config.value?.lyricOpacity ?? 1);

/*
 * 背景的三个数值走 store 而不是直接读 `config`：
 * 拖动滑杆时 store 是即时的，配置要等松手才更新。模板统一读 store，
 * 拖到一半不会因为「配置还没回来」而弹回旧值。
 */
const wallpaperBlur = computed(() => wallpaper.blur);
const wallpaperOpacity = computed(() => wallpaper.opacity);
const wallpaperDim = computed(() => wallpaper.dim);

/**
 * 模糊滑杆的取值。
 *
 * `null` 表示没调过，用主题默认值（浅色 22 / 深色 28）。滑杆总要有个
 * 位置可停，落位到实际生效值，用户看到的就是真实观感。
 */
const themeDefaultBlur = computed(() => (theme.resolvedMode === 'dark' ? 28 : 22));

const sidebarBlurValue = computed(() => wallpaper.sidebarBlur ?? themeDefaultBlur.value);
const playerBarBlurValue = computed(() => wallpaper.playerBarBlur ?? themeDefaultBlur.value);

const playerBarOpacity = computed(() => wallpaper.playerBarOpacity);

/**
 * 侧边栏不透明度滑杆取值。
 *
 * null 时的默认值随背景图变（没图实心 1，有图 0.62），
 * 这和 CSS 里 `--sidebar-alpha-base` 的规则必须一致。
 */
const sidebarOpacityValue = computed(() => {
  const fallback = config.value?.wallpaperFile ? 0.62 : 1;
  return Math.round((wallpaper.sidebarOpacity ?? fallback) * 100);
});
const cacheStats = ref<CacheStats | null>(null);
const cacheBusy = ref(false);
/** 缓存清理确认弹窗：打开时记住要清哪一类（undefined = 全部）。 */
const clearConfirmOpen = ref(false);
const clearConfirmKind = ref<CacheKind | undefined>(undefined);
/** 自定义颜色弹层：输入框里是待提交的色值。 */
const colorPanelOpen = ref(false);
const colorWrap = ref<HTMLElement | null>(null);
const hexDraft = ref('');
const currentColor = computed(() =>
  // 跟随主题时展示实际的渲染颜色，打开取色器不会悄悄把颜色固定成旧值。
  config.value?.lyricFollowTheme === true
    ? theme.paletteInfo.accent
    : (config.value?.lyricColor ?? '#ffffff'),
);
const isCustomColor = computed(
  () =>
    config.value?.lyricFollowTheme !== true &&
    !LYRIC_COLOR_OPTIONS.some((option) => option.value === currentColor.value),
);
const hexColor = computed(() => `#${hexDraft.value.trim().replace(/^#/, '')}`);
const hexValid = computed(() => /^#[0-9a-f]{6}$/i.test(hexColor.value));
// 托盘菜单、歌词窗口按钮也会改配置：订阅广播，三处状态保持一致。
const offPrefs = window.sakura.lyric.onPrefs((value) => {
  config.value = value;
});

onBeforeUnmount(() => {
  offPrefs();
  document.removeEventListener('mousedown', closeColorPanelOutside);
});

onMounted(async () => {
  document.addEventListener('mousedown', closeColorPanelOutside);
  try {
    config.value = await window.sakura.getConfig();
    deviceDraft.value = config.value.deviceName;
    // 背景层的状态源在这里：设置页一进来就和主进程对齐。
    wallpaper.apply(config.value);
  } catch {
    config.value = null;
  }
  try {
    appInfo.value = await window.sakura.getAppInfo();
  } catch {
    appInfo.value = null;
  }
  await loadCacheStats();
});

async function loadCacheStats(): Promise<void> {
  try {
    cacheStats.value = await window.sakura.cache.stats();
  } catch {
    cacheStats.value = null;
  }
}

function usageOf(kind: CacheKind): number {
  return cacheStats.value?.kinds.find((item) => item.kind === kind)?.bytes ?? 0;
}

function entriesOf(kind: CacheKind): number {
  return cacheStats.value?.kinds.find((item) => item.kind === kind)?.entries ?? 0;
}

function pickAudioCache(mb: number, label: string): void {
  if (config.value?.audioCacheMb === mb) return;
  void patchConfig({ audioCacheMb: mb }, `音频缓存：${label}`);
}

function pickCoverCache(mb: number, label: string): void {
  if (config.value?.coverCacheMb === mb) return;
  void patchConfig({ coverCacheMb: mb }, `封面缓存：${label}`);
}

function pickLyricTtl(days: number, label: string): void {
  if (config.value?.lyricCacheDays === days) return;
  void patchConfig({ lyricCacheDays: days }, `歌词保留：${label}`);
}

function pickMetaTtl(days: number, label: string): void {
  if (config.value?.metaCacheDays === days) return;
  void patchConfig({ metaCacheDays: days }, `歌曲信息保留：${label}`);
}

function requestClearCache(kind?: CacheKind): void {
  clearConfirmKind.value = kind;
  clearConfirmOpen.value = true;
}

async function confirmClearCache(): Promise<void> {
  const kind = clearConfirmKind.value;
  const label = kind ? CACHE_KIND_LABEL[kind] : '全部缓存';

  cacheBusy.value = true;
  try {
    cacheStats.value = await window.sakura.cache.clear(kind);
    toast.success(`${label}已清理`);
  } catch (caught) {
    toast.error(caught instanceof Error ? caught.message : '清理失败');
  } finally {
    cacheBusy.value = false;
    clearConfirmOpen.value = false;
  }
}

async function patchConfig(patch: DesktopConfigPatch, message: string): Promise<void> {
  saving.value = true;
  try {
    config.value = await window.sakura.updateConfig(patch);
    deviceDraft.value = config.value.deviceName;
    // 主进程会清洗数值（模糊取整、透明度收敛），以它返回的为准回写 store。
    wallpaper.apply(config.value);
    toast.success(message);
    // 调小额度会触发 LRU 清理，占用数字要跟着刷新。
    void loadCacheStats();
  } catch (caught) {
    toast.error(caught instanceof Error ? caught.message : '保存失败');
  } finally {
    saving.value = false;
  }
}

function saveDeviceName(): void {
  const name = deviceDraft.value.trim();
  if (!name) {
    toast.info('设备名不能为空');
    return;
  }
  void patchConfig({ deviceName: name }, '设备名已更新');
}

async function chooseDirectory(): Promise<void> {
  const dir = await window.sakura.chooseDirectory().catch(() => null);
  if (!dir) return;
  await patchConfig({ downloadDir: dir }, '下载目录已更新');
}

function openDownloadDir(): void {
  const dir = config.value?.downloadDir;
  if (dir) void window.sakura.showItemInFolder(dir);
}

const isWindows = window.sakura.platform === 'win32';

function toggleTray(next: boolean): void {
  void patchConfig({ closeToTray: next }, next ? '关闭窗口时收进托盘' : '关闭窗口时直接退出');
}

/**
 * 局域网协议开关列表。
 *
 * 列表本身由注册表提供，这里只接上「读配置 / 写配置」。
 * 加新协议时这个文件一行都不用改——只要主进程那边有对应的配置字段。
 */
const lanRegistry = useLanProtocols({
  readFlag: (key) => {
    const field = `${key}Enabled` as keyof DesktopConfig;
    return config.value?.[field] === true;
  },
  writeFlag: (key, next) => {
    const field = `${key}Enabled` as keyof DesktopConfigPatch;
    // 从注册表取标签：这里拿不到 `lanSwitches` 自己（还在初始化）。
    const label = lanRegistry.protocols.find((item) => item.key === key)?.label ?? key;
    void patchConfig(
      { [field]: next } as DesktopConfigPatch,
      `${label} 已${next ? '开启' : '关闭'}`,
    );
  },
});
const lanSwitches = lanRegistry.lanSwitches;

function toggleDesktopLyric(next: boolean): void {
  // 锁定状态跟随配置保留：重新开启后仍是上次的锁定/解锁状态，需要交互时去托盘或这里解锁。
  void patchConfig(
    { desktopLyric: next },
    next ? '桌面歌词已开启' : '桌面歌词已关闭',
  );
}

function toggleTaskbarPreview(next: boolean): void {
  void patchConfig({ taskbarPreview: next }, next ? '任务栏预览已开启' : '任务栏预览已关闭');
}

function toggleLyricLocked(next: boolean): void {
  void patchConfig({ lyricLocked: next }, next ? '歌词已锁定，鼠标可穿透' : '歌词已解锁');
}

function toggleLyricTwoLine(next: boolean): void {
  void patchConfig(
    { lyricTwoLine: next },
    next ? '桌面歌词已切换为双行显示' : '桌面歌词已切换为单行显示',
  );
}

function toggleLyricTrans(next: boolean): void {
  void patchConfig({ lyricShowTrans: next }, next ? '显示歌词翻译' : '隐藏歌词翻译');
}

function pickLyricColor(value: string, label: string): void {
  // 手动选色即视为不再跟随主题。
  if (config.value?.lyricColor === value && config.value?.lyricFollowTheme !== true) return;
  void patchConfig({ lyricColor: value, lyricFollowTheme: false }, `歌词颜色：${label}`);
}

function pickFollowTheme(): void {
  if (config.value?.lyricFollowTheme === true) return;
  colorPanelOpen.value = false;
  void patchConfig({ lyricFollowTheme: true }, '歌词颜色：跟随主题');
}

function toggleColorPanel(): void {
  colorPanelOpen.value = !colorPanelOpen.value;
  if (colorPanelOpen.value) hexDraft.value = currentColor.value;
}

/** 点弹层外面收起，避免面板一直挂在设置页上。 */
function closeColorPanelOutside(event: MouseEvent): void {
  if (!colorPanelOpen.value) return;
  const target = event.target as Node | null;
  if (target && colorWrap.value?.contains(target)) return;
  colorPanelOpen.value = false;
}

function applyHex(): void {
  if (!hexValid.value) return;
  const value = hexColor.value.toLowerCase();
  colorPanelOpen.value = false;
  pickLyricColor(value, value);
}

/** 系统取色器确认后直接生效，输入框同步成新色值。 */
function onNativeColorChange(event: Event): void {
  const value = (event.target as HTMLInputElement).value;
  hexDraft.value = value;
  pickLyricColor(value, value);
}

function onLyricFontInput(event: Event): void {
  lyricFontDraft.value = (event.target as HTMLInputElement).valueAsNumber;
}

async function commitLyricFont(event: Event): Promise<void> {
  const value = (event.target as HTMLInputElement).valueAsNumber;
  lyricFontDraft.value = value;
  await patchConfig({ lyricFontSize: value }, `歌词字号：${value}px`);
  lyricFontDraft.value = null;
}

function onLyricOpacityInput(event: Event): void {
  lyricOpacityDraft.value = (event.target as HTMLInputElement).valueAsNumber / 100;
}

async function commitLyricOpacity(event: Event): Promise<void> {
  const value = (event.target as HTMLInputElement).valueAsNumber / 100;
  lyricOpacityDraft.value = value;
  await patchConfig({ lyricOpacity: value }, `歌词透明度：${Math.round(value * 100)}%`);
  lyricOpacityDraft.value = null;
}

/* ---------------------------------------------------------------- 外观 */

/** 外观区的三个面板。顺序即展示顺序：从整体到局部。 */
const APPEARANCE_TABS = [
  { id: 'body', label: '主体' },
  { id: 'sidebar', label: '侧边栏' },
  { id: 'playerbar', label: '播放条' },
] as const;

type AppearanceTab = (typeof APPEARANCE_TABS)[number]['id'];

/**
 * 当前展开的面板。
 *
 * 不持久化：这是「看哪一组设置」的临时状态，不是偏好。
 * 每次进设置页都从「主体」开始，符合从整体到局部的浏览顺序。
 */
const appearanceTab = ref<AppearanceTab>('body');

/**
 * 选一张背景图。
 *
 * 图片由主进程复制进 `userData/wallpapers` 再返回新配置——这里只负责
 * 把结果同步给 store。取消（返回 null）时什么都不做，不弹提示。
 */
async function chooseWallpaper(): Promise<void> {
  saving.value = true;
  try {
    const result = await window.sakura.chooseWallpaper();
    if (!result) return;
    if (result.error) {
      toast.error(result.error);
      return;
    }
    config.value = result.config;
    wallpaper.apply(result.config);
    toast.success('背景已更新');
  } catch (caught) {
    toast.error(caught instanceof Error ? caught.message : '设置背景失败');
  } finally {
    saving.value = false;
  }
}

async function removeWallpaper(): Promise<void> {
  saving.value = true;
  try {
    config.value = await window.sakura.clearWallpaper();
    wallpaper.apply(config.value);
    toast.success('背景已移除');
  } catch (caught) {
    toast.error(caught instanceof Error ? caught.message : '移除失败');
  } finally {
    saving.value = false;
  }
}

/**
 * 背景滑杆的拖动预览。
 *
 * 拖动时只改 store（即时可见），松手才写盘——和歌词字号/透明度同一套做法。
 * 每拖一格都写一次配置会让 SQLite 被高频写入，而且 IPC 往返会拖慢滑杆。
 */
function onWallpaperBlurInput(event: Event): void {
  wallpaper.preview({ blur: (event.target as HTMLInputElement).valueAsNumber });
}

async function commitWallpaperBlur(event: Event): Promise<void> {
  const value = (event.target as HTMLInputElement).valueAsNumber;
  await patchConfig({ wallpaperBlur: value }, `背景模糊：${value}px`);
}

function onWallpaperOpacityInput(event: Event): void {
  wallpaper.preview({ opacity: (event.target as HTMLInputElement).valueAsNumber / 100 });
}

async function commitWallpaperOpacity(event: Event): Promise<void> {
  const value = (event.target as HTMLInputElement).valueAsNumber / 100;
  await patchConfig({ wallpaperOpacity: value }, `背景不透明度：${Math.round(value * 100)}%`);
}

function onWallpaperDimInput(event: Event): void {
  wallpaper.preview({ dim: (event.target as HTMLInputElement).valueAsNumber / 100 });
}

async function commitWallpaperDim(event: Event): Promise<void> {
  const value = (event.target as HTMLInputElement).valueAsNumber / 100;
  await patchConfig({ wallpaperDim: value }, `背景遮罩：${Math.round(value * 100)}%`);
}

function onPlayerBarOpacityInput(event: Event): void {
  wallpaper.preview({ playerBarOpacity: (event.target as HTMLInputElement).valueAsNumber / 100 });
}

/* -------- 侧边栏 -------- */

function onSidebarBlurInput(event: Event): void {
  wallpaper.preview({ sidebarBlur: (event.target as HTMLInputElement).valueAsNumber });
}

async function commitSidebarBlur(event: Event): Promise<void> {
  const value = (event.target as HTMLInputElement).valueAsNumber;
  await patchConfig({ sidebarBlur: value }, `侧边栏模糊：${value}px`);
}

function onSidebarOpacityInput(event: Event): void {
  wallpaper.preview({ sidebarOpacity: (event.target as HTMLInputElement).valueAsNumber / 100 });
}

async function commitSidebarOpacity(event: Event): Promise<void> {
  const value = (event.target as HTMLInputElement).valueAsNumber / 100;
  await patchConfig({ sidebarOpacity: value }, `侧边栏不透明度：${Math.round(value * 100)}%`);
}

/* -------- 播放条 -------- */

function onPlayerBarBlurInput(event: Event): void {
  wallpaper.preview({ playerBarBlur: (event.target as HTMLInputElement).valueAsNumber });
}

async function commitPlayerBarBlur(event: Event): Promise<void> {
  const value = (event.target as HTMLInputElement).valueAsNumber;
  await patchConfig({ playerBarBlur: value }, `播放条模糊：${value}px`);
}

async function commitPlayerBarOpacity(event: Event): Promise<void> {
  const value = (event.target as HTMLInputElement).valueAsNumber / 100;
  await patchConfig({ playerBarOpacity: value }, `播放条透明度：${Math.round(value * 100)}%`);
}

/**
 * 外观区是否偏离了默认值。
 *
 * 用来禁用「恢复默认」按钮：全都还是默认值时它没有意义，灰掉比点下去
 * 什么都不发生要好。只算外观区的字段，不碰背景图本身——用户选了图之后
 * 点「恢复默认」，该重置的是那几个数值，不是把他选的图删了。
 */
const appearanceDirty = computed(() => {
  const c = config.value;
  if (!c) return false;
  return (
    c.wallpaperBlur !== 24 ||
    c.wallpaperOpacity !== 1 ||
    c.wallpaperDim !== 0.35 ||
    c.sidebarBlur !== null ||
    c.sidebarOpacity !== null ||
    c.playerBarBlur !== null ||
    c.playerBarOpacity !== 0.84
  );
});

/**
 * 一次把所有外观设置恢复默认。
 *
 * 七个字段一起提交（而不是逐项 await）：这是一次原子操作，
 * 用户点一下就该全部回到默认，中间态没有意义，也省几次 IPC。
 *
 * 一律置 null 表示「没调过」，与主进程的清洗规则一致。
 */
async function resetAppearance(): Promise<void> {
  await patchConfig(
    {
      wallpaperBlur: 24,
      wallpaperOpacity: 1,
      wallpaperDim: 0.35,
      sidebarBlur: null,
      sidebarOpacity: null,
      playerBarBlur: null,
      playerBarOpacity: 0.84,
    },
    '外观已恢复默认',
  );
}

function pickQuality(quality: Quality): void {
  void player.setQuality(quality);
}
function pickDownloadQuality(quality: DownloadQuality): void {
  offline.setDownloadQuality(quality);
}

function pickRoute(platform: Platform, mode: RouteMode): void {
  player.setRouteMode(platform, mode);
}

function togglePlatform(platform: Platform, next: boolean): void {
  const error = preferences.setPlatformEnabled(platform, next);
  if (error) toast.error(error);
}

function toggleCapability(platform: Platform, capability: Capability, next: boolean): void {
  const error = preferences.setEnabled(platform, capability, next);
  if (error) toast.error(error);
}

function supportedCapabilities(platform: Platform): Capability[] {
  return CAPABILITIES.filter((capability) => preferences.supports(platform, capability));
}
</script>

<template>
  <div class="settings-view">
    <header class="head">
      <div>
        <p class="eyebrow">设置</p>
        <h1>偏好</h1>
        <p class="head-desc">
          平台开关会同步到云端；播放偏好、缓存与下载位置只影响这台设备。账号资料与第三方绑定在「账户中心」。
        </p>
      </div>
      <span class="chip">{{ auth.serverLabel }}</span>
    </header>

    <!-- 账号相关都在账户中心，这里只留一个入口 -->
    <RouterLink class="account-link" :to="{ name: 'account' }">
      <span class="account-link-icon"><AppIcon name="user" :size="14" /></span>
      <span class="account-link-copy">
        <strong>账号资料与第三方音乐账号</strong>
        <small>修改昵称、绑定网易云 / QQ 音乐、改密码，都在账户中心</small>
      </span>
      <AppIcon name="chevron-right" :size="14" class="account-link-arrow" />
    </RouterLink>

    <!-- 平台 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="sparkles" :size="14" /></span>
          <div>
            <h2>平台开关</h2>
            <p>关掉的平台不参与搜索、推荐与歌单聚合，能力开关决定「能拿它做什么」。</p>
          </div>
        </div>
        <span class="sync" :class="{ 'is-error': preferences.cloudError }">
          <template v-if="preferences.syncing">正在同步…</template>
          <template v-else-if="preferences.cloudError">{{ preferences.cloudError }}</template>
          <template v-else>已同步到云端</template>
        </span>
      </header>

      <div class="panel">
        <article
          v-for="item in preferences.manifest"
          :key="item.platform"
          class="platform"
        >
          <div class="row">
            <div class="row-copy">
              <strong>{{ item.label }}</strong>
              <small>
                {{
                  preferences.isPlatformEnabled(item.platform)
                    ? '已启用'
                    : '已停用 · 不参与搜索与推荐'
                }}
              </small>
            </div>
            <label class="switch">
              <input
                type="checkbox"
                :checked="preferences.isPlatformEnabled(item.platform)"
                @change="togglePlatform(item.platform, ($event.target as HTMLInputElement).checked)"
              />
              <span class="track" />
            </label>
          </div>

          <div class="caps" :class="{ muted: !preferences.isPlatformEnabled(item.platform) }">
            <label
              v-for="capability in supportedCapabilities(item.platform)"
              :key="capability"
              class="cap"
            >
              <input
                type="checkbox"
                class="cap-input"
                :checked="preferences.switches[item.platform][capability]"
                :disabled="!preferences.isPlatformEnabled(item.platform)"
                @change="
                  toggleCapability(
                    item.platform,
                    capability,
                    ($event.target as HTMLInputElement).checked,
                  )
                "
              />
              <span class="cap-box">
                <AppIcon name="check" :size="10" :stroke-width="3" />
              </span>
              <span class="cap-copy">
                <strong>{{ CAPABILITY_LABEL[capability] }}</strong>
                <small>{{ CAPABILITY_HINT[capability] }}</small>
              </span>
            </label>
          </div>
        </article>
      </div>
    </section>

    <!-- 设备与遥控 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="cast" :size="14" /></span>
          <div>
            <h2>设备与遥控</h2>
            <p>这台机器在其它设备上怎么显示，以及能否往局域网里的电视、音箱投放。</p>
          </div>
        </div>
      </header>

      <div class="panel">
        <div class="row">
          <div class="row-copy">
            <strong>设备名</strong>
            <small>多设备遥控时用来认出这台机器</small>
          </div>
          <div class="inline">
            <input v-model="deviceDraft" class="text-input" maxlength="40" :disabled="saving" />
            <button type="button" class="mini primary" :disabled="saving" @click="saveDeviceName">
              保存
            </button>
          </div>
        </div>

        <!--
          局域网投放只是一个说明行：没有开关，因为「开不开」完全由下面的协议决定。
          全关就是彻底关闭，任一开启就只启那一套。
          协议列表由注册表提供，加新协议不用改这里。
        -->
        <div class="row">
          <div class="row-copy">
            <strong>局域网投放</strong>
            <small>
              允许本机向同一网络里的设备投放音频。下面每套协议可以单独开关；
              全部关闭时完全停用，不监听设备通告，也不发出任何探测包。
            </small>
          </div>
        </div>

        <div v-for="item in lanSwitches" :key="item.key" class="row sub">
          <div class="row-copy">
            <strong>{{ item.label }}</strong>
            <small>{{ item.desc }}</small>
          </div>
          <label class="switch">
            <input
              type="checkbox"
              :checked="item.checked"
              :disabled="saving"
              @change="item.toggle(($event.target as HTMLInputElement).checked)"
            />
            <span class="track" />
          </label>
        </div>
      </div>
    </section>

    <!-- 外观 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="palette" :size="14" /></span>
          <div>
            <h2>外观</h2>
            <p>明暗与配色在右上角的调色板里切换，这里调的是各个表面自己的质感。</p>
          </div>
        </div>
        <!--
          一个总的重置，而不是每项旁边挂一个「跟随主题」。
          四项设置各配一个重置按钮，光是读那些按钮就比读滑杆费劲。
        -->
        <button
          type="button"
          class="option"
          :disabled="saving || !appearanceDirty"
          title="把外观区的所有设置恢复为默认值"
          @click="resetAppearance"
        >
          恢复默认
        </button>
      </header>

      <!--
        选图单独占一行，放在页签**上方**。
        
        它是个「选什么」的开关，不是「调多少」的参数——和下面那些滑杆
        不是一类东西。混进「主体」页签里，用户想换图得先切到那一页，
        而这个动作其实随时都可能发生。
      -->
      <div class="panel wallpaper-pick">
        <div class="row">
          <div class="row-copy">
            <strong>自定义背景</strong>
            <small>
              {{
                config?.wallpaperFile
                  ? '已设置背景图，可随时换一张或移除'
                  : '支持 PNG / JPG / WebP / GIF / AVIF，最大 32 MB'
              }}
            </small>
          </div>
          <div class="wallpaper-actions">
            <button type="button" class="option" :disabled="saving" @click="chooseWallpaper">
              {{ config?.wallpaperFile ? '换一张' : '选择图片' }}
            </button>
            <button
              v-if="config?.wallpaperFile"
              type="button"
              class="option danger"
              :disabled="saving"
              @click="removeWallpaper"
            >
              移除
            </button>
          </div>
        </div>
      </div>

      <!--
        三个面板切换而不是一路堆下来。
        原来六七个滑杆摊在一列里，用户很难看出哪个属于哪块——
        分组之后每个面板只显示自己那几个，认知负担小得多。

        没选背景图时不显示这排页签：那时候没有任何滑杆可调，
        摆一排空页签只会让人困惑。选了图之后页签才出现。
      -->
      <div v-if="config?.wallpaperFile" class="appearance-tabs" role="tablist">
        <button
          v-for="tab in APPEARANCE_TABS"
          :key="tab.id"
          type="button"
          role="tab"
          class="appearance-tab"
          :class="{ active: appearanceTab === tab.id }"
          :aria-selected="appearanceTab === tab.id"
          @click="appearanceTab = tab.id"
        >
          {{ tab.label }}
        </button>
      </div>

      <!-- ---------- 主体 ---------- -->
      <div v-if="config?.wallpaperFile && appearanceTab === 'body'" class="panel">
        <div class="row stack">
          <div class="row-copy">
            <strong>图片模糊</strong>
            <small>把背景虚化，前景的文字和图标更容易看清</small>
          </div>
          <div class="range-row">
            <input
              class="range"
              type="range"
              min="0"
              max="64"
              step="2"
              :value="wallpaperBlur"
              :disabled="saving"
              @input="onWallpaperBlurInput"
              @change="commitWallpaperBlur"
            />
            <span class="range-value">{{ wallpaperBlur }}px</span>
          </div>
        </div>

        <div class="row stack">
          <div class="row-copy">
            <strong>图片不透明度</strong>
            <small>调低会让主题底色透出来，背景更淡</small>
          </div>
          <div class="range-row">
            <input
              class="range"
              type="range"
              min="10"
              max="100"
              step="5"
              :value="Math.round(wallpaperOpacity * 100)"
              :disabled="saving"
              @input="onWallpaperOpacityInput"
              @change="commitWallpaperOpacity"
            />
            <span class="range-value">{{ Math.round(wallpaperOpacity * 100) }}%</span>
          </div>
        </div>

        <div class="row stack">
          <div class="row-copy">
            <strong>遮罩</strong>
            <small>在背景上叠一层底色；强度越高前景越清楚，0 为原图直出</small>
          </div>
          <div class="range-row">
            <input
              class="range"
              type="range"
              min="0"
              max="100"
              step="5"
              :value="Math.round(wallpaperDim * 100)"
              :disabled="saving"
              @input="onWallpaperDimInput"
              @change="commitWallpaperDim"
            />
            <span class="range-value">{{ Math.round(wallpaperDim * 100) }}%</span>
          </div>
        </div>
      </div>

      <!-- ---------- 侧边栏 ---------- -->
      <div v-else-if="config?.wallpaperFile && appearanceTab === 'sidebar'" class="panel">
        <div class="row stack">
          <div class="row-copy">
            <strong>模糊</strong>
            <small>侧边栏自己的毛玻璃强度；默认跟随主题（浅色 22px、深色 28px）</small>
          </div>
          <div class="range-row">
            <input
              class="range"
              type="range"
              min="0"
              max="64"
              step="2"
              :value="sidebarBlurValue"
              :disabled="saving"
              @input="onSidebarBlurInput"
              @change="commitSidebarBlur"
            />
            <span class="range-value">{{ sidebarBlurValue }}px</span>
          </div>
        </div>

        <div class="row stack">
          <div class="row-copy">
            <strong>不透明度</strong>
            <small>
              {{
                config?.wallpaperFile
                  ? '调低让背景图透上来；默认 62%'
                  : '没有背景图时默认不透明，调低会露出窗口底色'
              }}
            </small>
          </div>
          <div class="range-row">
            <input
              class="range"
              type="range"
              min="0"
              max="100"
              step="2"
              :value="sidebarOpacityValue"
              :disabled="saving"
              @input="onSidebarOpacityInput"
              @change="commitSidebarOpacity"
            />
            <span class="range-value">{{ sidebarOpacityValue }}%</span>
          </div>
        </div>
      </div>

      <!-- ---------- 播放条 ---------- -->
      <!--
        这里必须是 `v-else-if` 而不是 `v-else`。
        
        用 `v-else` 的话它是无条件的兜底分支：没有背景图时第一个面板
        （带 `config?.wallpaperFile`）不渲染，就轮到它接管，于是页签都
        没显示、播放条的滑杆却露在上面。
      -->
      <div v-else-if="config?.wallpaperFile" class="panel">
        <div class="row stack">
          <div class="row-copy">
            <strong>模糊</strong>
            <small>播放条自己的毛玻璃强度；默认跟随主题（浅色 22px、深色 28px）</small>
          </div>
          <div class="range-row">
            <input
              class="range"
              type="range"
              min="0"
              max="64"
              step="2"
              :value="playerBarBlurValue"
              :disabled="saving"
              @input="onPlayerBarBlurInput"
              @change="commitPlayerBarBlur"
            />
            <span class="range-value">{{ playerBarBlurValue }}px</span>
          </div>
        </div>

        <div class="row stack">
          <div class="row-copy">
            <strong>不透明度</strong>
            <small>调低会让底下的内容透上来；文字与控制键始终有模糊垫底</small>
          </div>
          <div class="range-row">
            <input
              class="range"
              type="range"
              min="30"
              max="100"
              step="2"
              :value="Math.round(playerBarOpacity * 100)"
              :disabled="saving"
              @input="onPlayerBarOpacityInput"
              @change="commitPlayerBarOpacity"
            />
            <span class="range-value">{{ Math.round(playerBarOpacity * 100) }}%</span>
          </div>
        </div>
      </div>
    </section>

    <!-- 播放 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="play" :size="14" filled /></span>
          <div>
            <h2>播放</h2>
            <p>音质降级时播放条会说明原因，不会静默改变你听到的档位。</p>
          </div>
        </div>
      </header>

      <div class="panel">
        <div class="row stack">
          <div class="row-copy">
            <strong>默认音质</strong>
            <small>平台没有这一档时会自动降级，并记住你的选择</small>
          </div>
          <div class="options">
            <button
              v-for="quality in PLAY_QUALITIES"
              :key="quality"
              type="button"
              class="option"
              :class="{ active: player.quality === quality }"
              @click="pickQuality(quality)"
            >
              {{ QUALITY_LABEL[quality] }}
            </button>
          </div>
        </div>

        <div v-for="platform in PLATFORMS" :key="platform" class="row stack">
          <div class="row-copy">
            <strong>{{ platformName(platform) }}取流方式</strong>
            <small>
              <template v-if="player.proxyOnly.includes(platform)">
                之前直连失败过，已记住改走中转
              </template>
              <template v-else>直连更省中转带宽；失败会自动回退</template>
            </small>
          </div>
          <div class="options">
            <button
              v-for="option in ROUTE_OPTIONS"
              :key="option.id"
              type="button"
              class="option"
              :class="{ active: (player.routeMode[platform] ?? 'auto') === option.id }"
              @click="pickRoute(platform, option.id)"
            >
              {{ option.label }}
            </button>
          </div>
        </div>
      </div>
    </section>

    <!-- 缓存 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="server" :size="14" /></span>
          <div>
            <h2>缓存</h2>
            <p>
              音频边播边存；歌词与歌曲信息到期回源，断网时回退旧数据。下载文件不受缓存清理影响。
            </p>
          </div>
        </div>
        <span class="sync">占用 {{ formatBytes(cacheStats?.totalBytes ?? 0) }}</span>
      </header>

      <div class="panel">
        <div v-for="kind in CACHE_KINDS" :key="kind" class="row">
          <div class="row-copy">
            <strong>{{ CACHE_KIND_LABEL[kind] }}</strong>
            <small>{{ CACHE_KIND_HINT[kind] }} · {{ entriesOf(kind) }} 项</small>
          </div>
          <div class="inline">
            <span class="cache-size">{{ formatBytes(usageOf(kind)) }}</span>
            <button
              type="button"
              class="mini"
              :disabled="cacheBusy || usageOf(kind) <= 0"
              @click="requestClearCache(kind)"
            >
              清理
            </button>
          </div>
        </div>

        <div class="row stack">
          <div class="row-copy">
            <strong>音频缓存上限</strong>
            <small>超出后淘汰最久未播放的音频；正在播放的文件会留到下次清理</small>
          </div>
          <div class="options">
            <button
              v-for="option in AUDIO_CACHE_OPTIONS"
              :key="option.value"
              type="button"
              class="option"
              :class="{ active: config?.audioCacheMb === option.value }"
              :disabled="saving"
              @click="pickAudioCache(option.value, option.label)"
            >
              {{ option.label }}
            </button>
          </div>
        </div>

        <div class="row stack">
          <div class="row-copy">
            <strong>封面缓存上限</strong>
            <small>封面与头像统一走本机代理，离线时也能显示已缓存过的图片</small>
          </div>
          <div class="options">
            <button
              v-for="option in COVER_CACHE_OPTIONS"
              :key="option.value"
              type="button"
              class="option"
              :class="{ active: config?.coverCacheMb === option.value }"
              :disabled="saving"
              @click="pickCoverCache(option.value, option.label)"
            >
              {{ option.label }}
            </button>
          </div>
        </div>

        <div class="row stack">
          <div class="row-copy">
            <strong>歌词保留时间</strong>
            <small>过期后下次播放重新拉取；拉取失败时仍显示旧歌词</small>
          </div>
          <div class="options">
            <button
              v-for="option in LYRIC_TTL_OPTIONS"
              :key="option.value"
              type="button"
              class="option"
              :class="{ active: config?.lyricCacheDays === option.value }"
              :disabled="saving"
              @click="pickLyricTtl(option.value, option.label)"
            >
              {{ option.label }}
            </button>
          </div>
        </div>

        <div class="row stack">
          <div class="row-copy">
            <strong>歌曲信息保留时间</strong>
            <small>歌曲、专辑、歌手详情共用这一份保留时间</small>
          </div>
          <div class="options">
            <button
              v-for="option in META_TTL_OPTIONS"
              :key="option.value"
              type="button"
              class="option"
              :class="{ active: config?.metaCacheDays === option.value }"
              :disabled="saving"
              @click="pickMetaTtl(option.value, option.label)"
            >
              {{ option.label }}
            </button>
          </div>
        </div>

        <div class="row">
          <div class="row-copy">
            <strong>清理全部缓存</strong>
            <small>不会删除已下载到本地的歌曲</small>
          </div>
          <button
            type="button"
            class="mini"
            :disabled="cacheBusy || !cacheStats || cacheStats.totalBytes <= 0"
            @click="requestClearCache()"
          >
            清理全部
          </button>
        </div>
      </div>
    </section>

    <!-- 桌面 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="monitor" :size="14" /></span>
          <div>
            <h2>桌面</h2>
            <p>这些设置只影响这台机器，不会同步到其它设备。</p>
          </div>
        </div>
      </header>

      <div class="panel">
        <div class="row">
          <div class="row-copy">
            <strong>关闭窗口时收进托盘</strong>
            <small>收进托盘后播放不中断，点托盘图标可恢复窗口</small>
          </div>
          <label class="switch">
            <input
              type="checkbox"
              :checked="config?.closeToTray ?? true"
              :disabled="saving"
              @change="toggleTray(($event.target as HTMLInputElement).checked)"
            />
            <span class="track" />
          </label>
        </div>

        <div class="row">
          <div class="row-copy">
            <strong>歌词页快捷键提示</strong>
            <small>全屏歌词底部那行「空格 播放 / 暂停 · Esc 收起」，关掉后不再出现</small>
          </div>
          <label class="switch">
            <input
              type="checkbox"
              :checked="ui.lyricHints"
              @change="ui.setLyricHints(($event.target as HTMLInputElement).checked)"
            />
            <span class="track" />
          </label>
        </div>

        <div class="row">
          <div class="row-copy">
            <strong>桌面歌词</strong>
            <small>置顶的透明歌词条，可拖动摆放；收进托盘后歌词也会继续显示</small>
          </div>
          <label class="switch">
            <input
              type="checkbox"
              :checked="config?.desktopLyric ?? false"
              :disabled="saving"
              @change="toggleDesktopLyric(($event.target as HTMLInputElement).checked)"
            />
            <span class="track" />
          </label>
        </div>

        <div v-if="isWindows" class="row">
          <div class="row-copy">
            <strong>任务栏预览</strong>
            <small>鼠标悬到任务栏图标上时，显示封面卡片与上一首 / 播放 / 下一首按钮</small>
          </div>
          <label class="switch">
            <input
              type="checkbox"
              :checked="config?.taskbarPreview ?? true"
              :disabled="saving"
              @change="toggleTaskbarPreview(($event.target as HTMLInputElement).checked)"
            />
            <span class="track" />
          </label>
        </div>

        <template v-if="config?.desktopLyric">
          <div class="row">
            <div class="row-copy">
              <strong>锁定桌面歌词</strong>
              <small>锁定后鼠标穿透、不再遮挡操作；可从托盘菜单或这里解锁</small>
            </div>
            <label class="switch">
              <input
                type="checkbox"
                :checked="config?.lyricLocked ?? false"
                :disabled="saving"
                @change="toggleLyricLocked(($event.target as HTMLInputElement).checked)"
              />
              <span class="track" />
            </label>
          </div>

          <div class="row">
            <div class="row-copy">
              <strong>双行显示</strong>
              <small>同时显示当前句和下一句；关闭后只显示当前句</small>
            </div>
            <label class="switch">
              <input
                type="checkbox"
                :checked="config?.lyricTwoLine ?? false"
                :disabled="saving"
                @change="toggleLyricTwoLine(($event.target as HTMLInputElement).checked)"
              />
              <span class="track" />
            </label>
          </div>

          <div class="row stack">
            <div class="row-copy">
              <strong>歌词字号</strong>
              <small>16–50px；桌面歌词的悬停工具条里也能直接调整</small>
            </div>
            <div class="range-row">
              <input
                class="range"
                type="range"
                min="16"
                max="50"
                step="2"
                :value="lyricFont"
                :disabled="saving"
                @input="onLyricFontInput"
                @change="commitLyricFont"
              />
              <span class="range-value">{{ lyricFont }}px</span>
            </div>
          </div>

          <div class="row stack">
            <div class="row-copy">
              <strong>歌词透明度</strong>
              <small>20%–100%，只影响歌词文字，不影响桌面上的其它内容</small>
            </div>
            <div class="range-row">
              <input
                class="range"
                type="range"
                min="20"
                max="100"
                step="5"
                :value="Math.round(lyricOpacity * 100)"
                :disabled="saving"
                @input="onLyricOpacityInput"
                @change="commitLyricOpacity"
              />
              <span class="range-value">{{ Math.round(lyricOpacity * 100) }}%</span>
            </div>
          </div>

          <div class="row stack">
            <div class="row-copy">
              <strong>歌词颜色</strong>
              <small>预设与标题栏配色一致；跟随主题会随配色切换</small>
            </div>
            <div class="options">
              <button
                type="button"
                class="option"
                :class="{ active: config?.lyricFollowTheme === true }"
                @click="pickFollowTheme"
              >
                跟随主题
              </button>
              <button
                v-for="option in LYRIC_COLOR_OPTIONS"
                :key="option.value"
                type="button"
                class="option"
                :class="{
                  active:
                    config?.lyricFollowTheme !== true &&
                    (config?.lyricColor ?? '#ffffff') === option.value,
                }"
                @click="pickLyricColor(option.value, option.label)"
              >
                {{ option.label }}
              </button>
              <div ref="colorWrap" class="color-custom-wrap">
                <button
                  type="button"
                  class="option color-custom-btn"
                  :class="{ active: isCustomColor || colorPanelOpen }"
                  title="自定义颜色"
                  @click="toggleColorPanel"
                >
                  <span
                    class="color-dot"
                    :style="isCustomColor ? { background: currentColor } : undefined"
                  />
                  自定义
                </button>

                <div v-if="colorPanelOpen" class="color-panel">
                  <label
                    class="color-panel__swatch"
                    :style="{ background: hexValid ? hexColor : currentColor }"
                    title="打开系统取色器"
                  >
                    <input
                      type="color"
                      :value="hexValid ? hexColor : currentColor"
                      @change="onNativeColorChange"
                    />
                  </label>
                  <div class="color-panel__body">
                    <input
                      v-model="hexDraft"
                      class="color-panel__hex"
                      type="text"
                      maxlength="7"
                      placeholder="#rrggbb"
                      spellcheck="false"
                      @keydown.enter.prevent="applyHex"
                    />
                    <button
                      type="button"
                      class="mini color-panel__apply"
                      :disabled="!hexValid"
                      @click="applyHex"
                    >
                      应用
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="row">
            <div class="row-copy">
              <strong>显示歌词翻译</strong>
              <small>歌曲带翻译时在原词下方小字显示</small>
            </div>
            <label class="switch">
              <input
                type="checkbox"
                :checked="config?.lyricShowTrans ?? true"
                :disabled="saving"
                @change="toggleLyricTrans(($event.target as HTMLInputElement).checked)"
              />
              <span class="track" />
            </label>
          </div>
        </template>

        <div class="row stack">
          <div class="row-copy">
            <strong>默认下载音质</strong>
            <small>在曲目的「…」菜单里也能为单首歌临时选音质；平台没有这一档时会自动降级</small>
          </div>
          <div class="options">
            <button
              type="button"
              class="option"
              :class="{ active: offline.downloadQuality === 'follow' }"
              @click="pickDownloadQuality('follow')"
            >
              跟随播放
            </button>
            <button
              v-for="quality in PLAY_QUALITIES"
              :key="quality"
              type="button"
              class="option"
              :class="{ active: offline.downloadQuality === quality }"
              @click="pickDownloadQuality(quality)"
            >
              {{ QUALITY_LABEL[quality] }}
            </button>
          </div>
        </div>

        <div class="row">
          <div class="row-copy">
            <strong>下载目录</strong>
            <small class="path" :title="config?.downloadDir ?? ''">
              {{ config?.downloadDir ?? '读取中…' }}
            </small>
          </div>
          <div class="inline">
            <button
              type="button"
              class="mini"
              :disabled="!config?.downloadDir"
              @click="openDownloadDir"
            >
              打开
            </button>
            <button type="button" class="mini" @click="chooseDirectory">选择…</button>
          </div>
        </div>
      </div>
    </section>

    <!-- 快捷键 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="list" :size="14" /></span>
          <div>
            <h2>快捷键</h2>
            <p>在输入框里不生效，避免打断输入。</p>
          </div>
        </div>
      </header>

      <div class="panel">
        <div class="shortcuts">
          <div class="shortcut"><span class="keys"><kbd>Space</kbd></span><span>播放 / 暂停</span></div>
          <div class="shortcut">
            <span class="keys"><kbd>←</kbd><kbd>→</kbd></span><span>后退 / 前进 5 秒</span>
          </div>
          <div class="shortcut"><span class="keys"><kbd>N</kbd><kbd>P</kbd></span><span>下一首 / 上一首</span></div>
          <div class="shortcut">
            <span class="keys"><kbd>Ctrl</kbd><kbd>↑</kbd><kbd>↓</kbd></span><span>音量 ±5%</span>
          </div>
          <div class="shortcut"><span class="keys"><kbd>M</kbd></span><span>静音</span></div>
          <div class="shortcut"><span class="keys"><kbd>Q</kbd><kbd>L</kbd></span><span>队列 / 歌词</span></div>
          <div class="shortcut">
            <span class="keys"><kbd>Ctrl</kbd><kbd>F</kbd></span><span>聚焦搜索</span>
          </div>
        </div>
      </div>
    </section>

    <!-- 关于 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="shield" :size="14" /></span>
          <div>
            <h2>关于</h2>
            <p>版本、运行环境与开源致谢。</p>
          </div>
        </div>
      </header>

      <div class="panel">
        <div class="about-row">
          <span class="about-version">Sakura Music Desktop {{ appInfo?.version ?? '0.1.0' }}</span>
          <span class="about-meta">{{ appInfo?.platform ?? '' }} {{ appInfo?.arch ?? '' }} · Electron {{ appInfo?.electron ?? '' }}</span>
        </div>
        <div class="about-credit">
          <span>
            部分播放页效果（雾笺 / 绘光 / 町景）移植自开源项目
            <a
              class="about-link"
              href="https://github.com/chthollyphile/folia-major"
              target="_blank"
              rel="noopener noreferrer"
            >
              Folia
              <AppIcon name="external" :size="10" />
            </a>
            ，感谢原作者与所有贡献者。
          </span>
        </div>
        <div class="device-id">
          <span class="device-id-label">设备 ID</span>
          <code>{{ config?.deviceId ?? '—' }}</code>
        </div>
      </div>
    </section>
  </div>

  <ConfirmDialog
    :visible="clearConfirmOpen"
    :title="clearConfirmKind ? `清理${CACHE_KIND_LABEL[clearConfirmKind]}` : '清理全部缓存'"
    message="清理后下次播放或浏览时会重新下载，不影响已下载到本地的歌曲。"
    confirm-label="清理"
    danger
    :busy="cacheBusy"
    @confirm="confirmClearCache"
    @close="clearConfirmOpen = false"
  />
</template>

<style scoped>
.settings-view {
  display: flex;
  max-width: 940px;
  margin: 0 auto;
  flex-direction: column;
  gap: 22px;
  animation: fade-up var(--dur-slow) var(--ease);
}

/* ---------------- 顶部 ---------------- */

.head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 14px;
  padding: 24px 26px;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background:
    radial-gradient(
      520px 220px at 6% 0%,
      color-mix(in srgb, var(--accent) 18%, transparent),
      transparent 72%
    ),
    linear-gradient(135deg, var(--surface-strong), color-mix(in srgb, var(--surface) 40%, transparent));
  box-shadow: var(--shadow-sm);
}

.head h1 {
  margin-top: 4px;
  font-size: 26px;
  font-weight: 800;
  letter-spacing: -0.02em;
}

.head-desc {
  max-width: 560px;
  margin-top: 8px;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.7;
}

/* ---------------- 账户入口 ---------------- */

.account-link {
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 12px 16px;
  border: 1px solid color-mix(in srgb, var(--accent) 18%, var(--border));
  border-radius: var(--radius-lg);
  background: color-mix(in srgb, var(--accent) 6%, transparent);
  color: var(--text);
  transition:
    border-color var(--dur) var(--ease),
    background var(--dur) var(--ease);
}

.account-link:hover {
  border-color: color-mix(in srgb, var(--accent) 42%, transparent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}

.account-link-icon {
  display: grid;
  width: 30px;
  height: 30px;
  flex: none;
  place-items: center;
  border-radius: 10px;
  background: var(--accent-soft);
  color: var(--accent);
}

.account-link-copy {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}

.account-link-copy strong {
  font-size: 12.5px;
  font-weight: 700;
}

.account-link-copy small {
  color: var(--text-faint);
  font-size: 10.5px;
}

.account-link-arrow {
  flex: none;
  color: var(--text-faint);
}

/* ---------------- 分组：标题在卡片外，卡片本身只装行 ---------------- */

.section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 10px;
  padding: 0 4px;
}

.section-title {
  display: flex;
  min-width: 0;
  align-items: flex-start;
  gap: 10px;
}

.section-icon {
  display: grid;
  width: 28px;
  height: 28px;
  flex: none;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: color-mix(in srgb, var(--surface) 60%, transparent);
  color: var(--text-muted);
}

.section-head h2 {
  font-size: 15px;
  font-weight: 750;
  letter-spacing: -0.01em;
}

.section-head p {
  margin-top: 3px;
  color: var(--text-faint);
  font-size: 10.5px;
  line-height: 1.6;
}

.sync {
  flex: none;
  padding: 2px 9px;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  color: var(--text-faint);
  font-size: 10px;
  font-weight: 650;
  white-space: nowrap;
}

.sync.is-error {
  border-color: color-mix(in srgb, #e0453a 32%, transparent);
  color: #e0453a;
}

/* 一层卡片装所有行：行之间只用细分隔线，不再一行一个边框。 */
.panel {
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: color-mix(in srgb, var(--surface) 46%, transparent);
  box-shadow: var(--shadow-sm);
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  padding: 14px 18px;
  transition: background var(--dur) var(--ease);
}

.panel > .row + .row {
  border-top: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
}

.row:hover {
  background: color-mix(in srgb, var(--surface) 34%, transparent);
}

.row.stack {
  flex-direction: column;
  align-items: stretch;
  gap: 10px;
}

/*
 * 协议行：挂在「局域网投放」这条说明下面，用左侧一道竖线表示从属关系。
 * 那一行只是说明、没有开关，所以层级必须靠视觉区分出来。
 */
.row.sub {
  position: relative;
  padding-left: 34px;
}

.row.sub::before {
  position: absolute;
  top: 14px;
  bottom: 14px;
  left: 20px;
  width: 1px;
  background: var(--border-strong);
  content: '';
}

.row-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 3px;
}

.row-copy strong {
  font-size: 12.5px;
  font-weight: 700;
}

.row-copy small {
  color: var(--text-faint);
  font-size: 10.5px;
  line-height: 1.6;
  word-break: break-all;
}

.row-copy .path {
  overflow: hidden;
  font-family: var(--font-mono);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ---------------- 平台 ---------------- */

.platform + .platform {
  border-top: 1px solid var(--border);
}

.platform .row {
  padding-bottom: 6px;
}

.platform .row:hover {
  background: transparent;
}

.caps {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 2px 20px;
  padding: 0 18px 14px;
  transition: opacity var(--dur) var(--ease);
}

.caps.muted {
  opacity: 0.45;
}

/* 能力项不再各占一个带边框的小盒子，做成朴素的勾选行。 */
.cap {
  position: relative;
  display: flex;
  min-width: 0;
  align-items: flex-start;
  gap: 9px;
  padding: 6px 0;
  cursor: pointer;
  border-radius: var(--radius-sm);
}

.cap-input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
}

.cap-box {
  display: grid;
  width: 16px;
  height: 16px;
  flex: none;
  margin-top: 1px;
  place-items: center;
  border: 1px solid var(--border-strong);
  border-radius: 5px;
  background: transparent;
  color: transparent;
  transition:
    background var(--dur-fast) var(--ease),
    border-color var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}

.cap:hover .cap-box {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border-strong));
}

.cap-input:checked + .cap-box {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-contrast);
}

.cap-input:focus-visible + .cap-box {
  outline: 2px solid color-mix(in srgb, var(--accent) 45%, transparent);
  outline-offset: 2px;
}

.cap-input:disabled + .cap-box {
  opacity: 0.5;
}

.cap-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 1px;
}

.cap-copy strong {
  font-size: 11.5px;
  font-weight: 650;
}

.cap-copy small {
  color: var(--text-faint);
  font-size: 10px;
  line-height: 1.5;
}

/* ---------------- 选项 ---------------- */

.options {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.range-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

/*
 * 选图那一行：单独一块，和下面的页签拉开距离。
 *
 * 它不属于任何页签，视觉上要和「页签 + 面板」这一组分开，
 * 否则容易被读成「主体页签的一部分」。
 */
.wallpaper-pick {
  margin-bottom: 14px;
}

/* 背景图的两个按钮：并排靠右，和右侧开关列对齐。 */
.wallpaper-actions {
  display: flex;
  flex: none;
  gap: 8px;
}

/*
 * 外观区的面板切换：分段控件（segmented control）。
 *
 * 浅灰底槽 + 淡染滑块 + 阴影，选中项「浮」在槽里。比起下划线式页签，
 * 这种样式把「当前在哪一档」表达得更硬——滑块是个实体，一眼就能看到。
 *
 * 三段等宽平分底槽：底槽本身会被父级（`.section` 是纵向 flex）拉到整宽，
 * 如果按钮只占内容宽度就会全挤在左边、右边空一大截。等宽之后
 * 每一档的点击区域一样大，也更符合分段控件该有的样子。
 */
.appearance-tabs {
  display: flex;
  gap: 2px;
  margin-bottom: 12px;
  padding: 3px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: color-mix(in srgb, var(--text) 6%, transparent);
}

.appearance-tab {
  flex: 1;
  padding: 7px 0;
  border-radius: 7px;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 600;
  text-align: center;
  transition:
    color var(--dur) var(--ease),
    background var(--dur) var(--ease),
    box-shadow var(--dur) var(--ease);
}

.appearance-tab:hover:not(.active) {
  color: var(--text);
}

/*
 * 选中态：主色调淡底 + 一圈同色描边 + 一层扩散阴影。
 *
 * 不用纯白：这个界面上到处是半透明的毛玻璃，一块纯白会显得「糊上去」
 * 且和周围脱节。改成主色调的淡染之后，滑块和选中文字是同一个色相，
 * 整体是「这一档被点亮了」而不是「贴了张白纸」。
 *
 * 描边和阴影都用 `--accent` / `--shadow-color` 算，深色主题下自动适配。
 */
.appearance-tab.active {
  color: var(--accent);
  background: var(--accent-soft);
  box-shadow:
    0 0 0 1px color-mix(in srgb, var(--accent) 30%, transparent),
    0 1px 3px color-mix(in srgb, var(--shadow-color) 45%, transparent);
}

/* 移除是破坏性操作：用 danger 色提示，避免和「换一张」混成一样。 */
.option.danger {
  border-color: color-mix(in srgb, var(--danger) 34%, transparent);
  color: var(--danger);
}

.option.danger:hover {
  border-color: var(--danger);
  background: color-mix(in srgb, var(--danger) 10%, transparent);
}

.range {
  flex: 1;
  min-width: 0;
  height: 4px;
  accent-color: var(--accent);
  cursor: pointer;
}

.range:disabled {
  cursor: default;
  opacity: 0.5;
}

.range-value {
  min-width: 42px;
  color: var(--text-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.option {
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 600;
  transition:
    border-color var(--dur) var(--ease),
    background var(--dur) var(--ease),
    color var(--dur) var(--ease);
}

.option:hover {
  border-color: var(--border-strong);
  color: var(--text);
}

.option.active {
  border-color: color-mix(in srgb, var(--accent) 40%, transparent);
  background: var(--accent-soft);
  color: var(--accent);
}

/* 自定义颜色：胶囊入口 + 内联取色弹层（系统取色器 + HEX 输入）。 */
.color-custom-wrap {
  position: relative;
  display: inline-flex;
}

.color-custom-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.color-dot {
  width: 12px;
  height: 12px;
  flex: none;
  border-radius: 50%;
  background: conic-gradient(#ff6b6b, #ffd166, #8bd17c, #8be9fd, #9aa8ff, #d5b8ff, #ff6b6b);
}

.color-panel {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  z-index: 30;
  display: flex;
  gap: 10px;
  width: 234px;
  padding: 10px;
  border: 1px solid var(--border-strong);
  border-radius: 12px;
  background: var(--bg-elevated);
  box-shadow: 0 14px 34px rgba(15, 23, 42, 0.18);
}

.color-panel__swatch {
  position: relative;
  width: 46px;
  height: 46px;
  flex: none;
  border: 1px solid var(--border);
  border-radius: 10px;
  cursor: pointer;
  overflow: hidden;
}

.color-panel__swatch input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  padding: 0;
  border: none;
  opacity: 0;
  cursor: pointer;
}

.color-panel__body {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 8px;
}

.color-panel__hex {
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-soft);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  letter-spacing: 0.03em;
}

.color-panel__hex:focus {
  outline: none;
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
}

.color-panel__apply {
  height: 28px;
  align-self: flex-end;
}

/* ---------------- 输入与按钮 ---------------- */

.inline {
  display: flex;
  flex: none;
  align-items: center;
  gap: 7px;
}

.text-input {
  width: 200px;
  height: 30px;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  outline: none;
  transition: border-color var(--dur) var(--ease);
}

.text-input:focus {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
}

.cache-size {
  min-width: 64px;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.mini {
  display: inline-flex;
  height: 30px;
  align-items: center;
  gap: 4px;
  padding: 0 13px;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 650;
  transition:
    border-color var(--dur) var(--ease),
    background var(--dur) var(--ease),
    color var(--dur) var(--ease);
}

.mini:hover:not(:disabled) {
  border-color: var(--border-strong);
  color: var(--text);
}

.mini:disabled {
  opacity: 0.55;
  cursor: default;
}

.mini.primary {
  border-color: color-mix(in srgb, var(--accent) 34%, transparent);
  background: var(--accent-soft);
  color: var(--accent);
}

.mini.primary:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  color: var(--accent);
}

/* ---------------- 开关 ---------------- */

.switch {
  position: relative;
  display: inline-flex;
  flex: none;
  align-items: center;
  cursor: pointer;
}

.switch input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
}

.switch .track {
  position: relative;
  display: block;
  width: 38px;
  height: 22px;
  border-radius: var(--radius-pill);
  background: var(--border-strong);
  transition: background var(--dur) var(--ease);
}

.switch .track::after {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--surface-strong);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
  content: '';
  transition: transform var(--dur) var(--ease);
}

.switch input:checked + .track {
  background: var(--accent);
}

.switch input:checked + .track::after {
  transform: translateX(16px);
}

.switch input:focus-visible + .track {
  outline: 2px solid color-mix(in srgb, var(--accent) 50%, transparent);
  outline-offset: 2px;
}

/* ---------------- 快捷键 ---------------- */

/* 快捷键做成一张「对照表」：左键位、右说明，行间用虚线分隔。 */
.shortcuts {
  display: flex;
  flex-direction: column;
  padding: 4px 18px;
}

.shortcut {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 9px 0;
  color: var(--text-muted);
  font-size: 11.5px;
}

.shortcut + .shortcut {
  border-top: 1px dashed color-mix(in srgb, var(--border) 72%, transparent);
}

.shortcut > span:last-child {
  margin-left: auto;
  color: var(--text-faint);
  text-align: right;
}

.shortcut .keys {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
  min-width: 96px;
}

.shortcut kbd {
  display: inline-flex;
  min-width: 22px;
  height: 21px;
  align-items: center;
  justify-content: center;
  padding: 0 5px;
  border: 1px solid var(--border-strong);
  border-bottom-width: 2px;
  border-radius: 5px;
  background: var(--surface-hover);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 10px;
}

/* ---------------- 关于 ---------------- */

.about-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding: 14px 18px;
}

.about-version {
  font-size: 12.5px;
  font-weight: 700;
}

.about-meta {
  color: var(--text-faint);
  font-size: 10.5px;
}

.about-credit {
  padding: 12px 18px;
  border-top: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
  color: var(--text-faint);
  font-size: 10.5px;
  line-height: 1.8;
}

.about-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--accent);
  font-weight: 650;
  text-decoration: none;
}

.about-link:hover {
  text-decoration: underline;
}

.device-id {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 18px 14px;
  border-top: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
}

.device-id-label {
  flex: none;
  color: var(--text-faint);
  font-size: 10px;
  font-weight: 650;
}

.device-id code {
  overflow: hidden;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ---------------- 窄窗口 ---------------- */

@media (max-width: 720px) {
  .row {
    flex-wrap: wrap;
    gap: 12px;
  }

  .inline {
    width: 100%;
  }

  .text-input {
    flex: 1;
    width: auto;
  }

  .shortcut .keys {
    min-width: 76px;
  }
}
</style>
