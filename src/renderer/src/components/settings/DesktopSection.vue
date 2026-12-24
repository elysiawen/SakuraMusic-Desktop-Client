<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import ColorPickerDialog from '@/components/common/ColorPickerDialog.vue';
import SettingOptions from '@/components/settings/SettingOptions.vue';
import SettingRow from '@/components/settings/SettingRow.vue';
import SettingSection from '@/components/settings/SettingSection.vue';
import SettingSlider from '@/components/settings/SettingSlider.vue';
import SettingSwitch from '@/components/settings/SettingSwitch.vue';
import { QUALITY_LABEL } from '@/api/types';
import { useSettings } from '@/composables/useSettings';
import { useToast } from '@/composables/useToast';
import { useOfflineStore, type DownloadQuality } from '@/stores/offline';
import { PLAY_QUALITIES } from '@/stores/player';
import { PALETTES, useThemeStore } from '@/stores/theme';
import { useUiStore } from '@/stores/ui';

/**
 * 桌面。
 *
 * 这台机器自己的行为：托盘、桌面歌词、任务栏预览、下载目录。
 * 与账号无关，所以全都只写本地配置。
 */
const { config, saving, patch } = useSettings();
const toast = useToast();
const offline = useOfflineStore();
const theme = useThemeStore();
const ui = useUiStore();

const isWindows = window.sakura.platform === 'win32';

/* ---------------- 托盘 / 桌面歌词 ---------------- */

function toggleTray(next: boolean): void {
  void patch({ closeToTray: next }, next ? '关闭窗口时收进托盘' : '关闭窗口时直接退出');
}

function toggleDesktopLyric(next: boolean): void {
  // 锁定状态跟随配置保留：重新开启后仍是上次的锁定/解锁状态，
  // 需要交互时去托盘或这里解锁。
  void patch({ desktopLyric: next }, next ? '桌面歌词已开启' : '桌面歌词已关闭');
}

function toggleTaskbarPreview(next: boolean): void {
  void patch({ taskbarPreview: next }, next ? '任务栏预览已开启' : '任务栏预览已关闭');
}

/* ---------------- OBS 叠加层 ---------------- */

/** 端口草稿：和设备名一样，点「保存」时才写盘。 */
const overlayPortDraft = ref('');

watch(
  () => config.value?.obsOverlayPort,
  (port) => {
    if (port !== undefined) overlayPortDraft.value = String(port);
  },
  { immediate: true },
);

const overlayPort = computed(() => config.value?.obsOverlayPort ?? 17890);
const overlayUrl = computed(() => `http://127.0.0.1:${overlayPort.value}/overlay`);

/** 在系统浏览器里打开可视化自定义页（由主进程的叠加层服务提供）。 */
function openOverlayCustomize(): void {
  void window.sakura.openExternal(`http://127.0.0.1:${overlayPort.value}/`);
}

async function toggleObsOverlay(next: boolean): Promise<void> {
  await patch({ obsOverlay: next }, next ? 'OBS 叠加层已开启' : 'OBS 叠加层已关闭');
  if (!next) return;
  // 端口被占用等启动失败要明确告诉用户，否则 OBS 里会一直加载不出来。
  const status = await window.sakura.overlay.status().catch(() => null);
  if (status?.error) toast.error(`叠加层服务未启动：${status.error}`);
}

async function saveOverlayPort(): Promise<void> {
  const port = Number(overlayPortDraft.value);
  if (!Number.isInteger(port) || port < 1025 || port > 65535) {
    toast.error('端口需为 1025–65535 之间的整数');
    return;
  }
  await patch({ obsOverlayPort: port }, `OBS 叠加层端口：${port}`);
  if (config.value?.obsOverlay) {
    const status = await window.sakura.overlay.status().catch(() => null);
    if (status?.error) toast.error(`叠加层服务未启动：${status.error}`);
  }
}

async function copyOverlayUrl(): Promise<void> {
  try {
    await navigator.clipboard.writeText(overlayUrl.value);
    toast.success('叠加层地址已复制');
  } catch {
    toast.error('复制失败，请手动复制地址');
  }
}

function toggleLyricLocked(next: boolean): void {
  void patch({ lyricLocked: next }, next ? '歌词已锁定，鼠标可穿透' : '歌词已解锁');
}

function toggleLyricTwoLine(next: boolean): void {
  void patch(
    { lyricTwoLine: next },
    next ? '桌面歌词已切换为双行显示' : '桌面歌词已切换为单行显示',
  );
}

function toggleLyricTrans(next: boolean): void {
  void patch({ lyricShowTrans: next }, next ? '显示歌词翻译' : '隐藏歌词翻译');
}

/* ---------------- 歌词字号 / 透明度 ---------------- */

/** 拖动预览：拖动时不写盘，松手后再提交。 */
const lyricFontDraft = ref<number | null>(null);
const lyricOpacityDraft = ref<number | null>(null);

const lyricFont = computed(() => lyricFontDraft.value ?? config.value?.lyricFontSize ?? 32);
const lyricOpacity = computed(() => lyricOpacityDraft.value ?? config.value?.lyricOpacity ?? 1);

function onLyricFontInput(value: number): void {
  lyricFontDraft.value = value;
}

async function commitLyricFont(value: number): Promise<void> {
  lyricFontDraft.value = value;
  await patch({ lyricFontSize: value }, `歌词字号：${value}px`);
  lyricFontDraft.value = null;
}

function onLyricOpacityInput(value: number): void {
  lyricOpacityDraft.value = value / 100;
}

async function commitLyricOpacity(value: number): Promise<void> {
  const ratio = value / 100;
  lyricOpacityDraft.value = ratio;
  await patch({ lyricOpacity: ratio }, `歌词透明度：${Math.round(ratio * 100)}%`);
  lyricOpacityDraft.value = null;
}

/* ---------------- 歌词颜色 ---------------- */

/** 歌词颜色预设直接用主题的几套主色，和标题栏配色一一对应。 */
const LYRIC_COLOR_OPTIONS = PALETTES.map((item) => ({ value: item.accent, label: item.name }));

/** 取色弹窗是否打开。 */
const colorPickerOpen = ref(false);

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

function pickLyricColor(value: string, label: string): void {
  // 手动选色即视为不再跟随主题。
  if (config.value?.lyricColor === value && config.value?.lyricFollowTheme !== true) return;
  void patch({ lyricColor: value, lyricFollowTheme: false }, `歌词颜色：${label}`);
}

function pickFollowTheme(): void {
  if (config.value?.lyricFollowTheme === true) return;
  colorPickerOpen.value = false;
  void patch({ lyricFollowTheme: true }, '歌词颜色：跟随主题');
}

/** 弹窗应用：歌词只要一个色值，`accent2` 忽略。 */
function onLyricColorApply(accent: string): void {
  colorPickerOpen.value = false;
  pickLyricColor(accent, accent);
}

/* ---------------- 下载 ---------------- */

const DOWNLOAD_QUALITY_OPTIONS = [
  { value: 'follow', label: '跟随播放' },
  ...PLAY_QUALITIES.map((quality) => ({ value: quality, label: QUALITY_LABEL[quality] })),
];

function pickDownloadQuality(value: string | number): void {
  offline.setDownloadQuality(value as DownloadQuality);
}

async function chooseDirectory(): Promise<void> {
  const dir = await window.sakura.chooseDirectory().catch(() => null);
  if (!dir) return;
  await patch({ downloadDir: dir }, '下载目录已更新');
}

function openDownloadDir(): void {
  const dir = config.value?.downloadDir;
  if (dir) void window.sakura.showItemInFolder(dir);
}
</script>

<template>
  <SettingSection icon="monitor" title="桌面" desc="这些设置只影响这台机器，不会同步到其它设备。">
    <div class="panel">
      <SettingSwitch
        title="关闭窗口时收进托盘"
        desc="收进托盘后播放不中断，点托盘图标可恢复窗口"
        :checked="config?.closeToTray ?? true"
        :disabled="saving"
        @change="toggleTray"
      />

      <SettingSwitch
        title="歌词页快捷键提示"
        desc="全屏歌词底部那行「空格 播放 / 暂停 · Esc 收起」，关掉后不再出现"
        :checked="ui.lyricHints"
        @change="ui.setLyricHints"
      />

      <SettingSwitch
        title="桌面歌词"
        desc="置顶的透明歌词条，可拖动摆放；收进托盘后歌词也会继续显示"
        :checked="config?.desktopLyric ?? false"
        :disabled="saving"
        @change="toggleDesktopLyric"
      />

      <!-- 桌面歌词关掉时，下面这些细节设置没有意义，一并收起。 -->
      <template v-if="config?.desktopLyric">
        <SettingSwitch
          sub
          title="锁定桌面歌词"
          desc="锁定后鼠标穿透、不再遮挡操作；可从托盘菜单或这里解锁"
          :checked="config?.lyricLocked ?? false"
          :disabled="saving"
          @change="toggleLyricLocked"
        />

        <SettingSwitch
          sub
          title="双行显示"
          desc="同时显示当前句和下一句；关闭后只显示当前句"
          :checked="config?.lyricTwoLine ?? false"
          :disabled="saving"
          @change="toggleLyricTwoLine"
        />

        <SettingSlider
          sub
          title="歌词字号"
          desc="16–50px；桌面歌词的悬停工具条里也能直接调整"
          :value="lyricFont"
          :min="16"
          :max="50"
          :step="2"
          :display="`${lyricFont}px`"
          :disabled="saving"
          @preview="onLyricFontInput"
          @commit="commitLyricFont"
        />

        <SettingSlider
          sub
          title="歌词透明度"
          desc="20%–100%，只影响歌词文字，不影响桌面上的其它内容"
          :value="Math.round(lyricOpacity * 100)"
          :min="20"
          :max="100"
          :step="5"
          :display="`${Math.round(lyricOpacity * 100)}%`"
          :disabled="saving"
          @preview="onLyricOpacityInput"
          @commit="commitLyricOpacity"
        />

        <SettingRow
          sub
          stack
          title="歌词颜色"
          desc="预设与标题栏配色一致；跟随主题会随配色切换"
        >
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

            <button
              type="button"
              class="option color-custom-btn"
              :class="{ active: isCustomColor || colorPickerOpen }"
              title="自定义颜色"
              @click="colorPickerOpen = true"
            >
              <span class="color-dot" :style="isCustomColor ? { background: currentColor } : undefined" />
              自定义
            </button>
          </div>
        </SettingRow>

        <SettingSwitch
          sub
          title="显示歌词翻译"
          desc="歌曲带翻译时在原词下方小字显示"
          :checked="config?.lyricShowTrans ?? true"
          :disabled="saving"
          @change="toggleLyricTrans"
        />
      </template>

      <SettingSwitch
        v-if="isWindows"
        title="任务栏预览"
        desc="鼠标悬到任务栏图标上时，显示封面卡片与上一首 / 播放 / 下一首按钮"
        :checked="config?.taskbarPreview ?? true"
        :disabled="saving"
        @change="toggleTaskbarPreview"
      />

      <SettingSwitch
        title="OBS 叠加层"
        desc="在 OBS 添加「浏览器源」显示当前歌曲；只监听本机 127.0.0.1，不对外网开放"
        :checked="config?.obsOverlay ?? false"
        :disabled="saving"
        @change="toggleObsOverlay"
      />

      <template v-if="config?.obsOverlay">
        <SettingRow
          sub
          stack
          title="叠加层地址"
          desc="OBS → 添加来源 → 浏览器源，粘贴下面地址即可；页面背景透明，宽高按需调整"
        >
          <div class="inline overlay-url-row">
            <input
              class="text-input overlay-url"
              :value="overlayUrl"
              readonly
              @focus="($event.target as HTMLInputElement).select()"
            />
            <button type="button" class="mini primary" @click="copyOverlayUrl">复制</button>
          </div>
        </SettingRow>

        <SettingRow
          sub
          title="自定义外观"
          desc="在浏览器里打开可视化编辑器，实时预览并调整布局、配色、字体与显示内容，支持多套预设组合"
        >
          <button type="button" class="mini primary" @click="openOverlayCustomize">
            打开编辑器
          </button>
        </SettingRow>

        <SettingRow sub title="监听端口" desc="1025–65535；修改后需同步更新 OBS 浏览器源里的地址">
          <div class="inline">
            <input
              v-model="overlayPortDraft"
              class="text-input overlay-port"
              inputmode="numeric"
              maxlength="5"
              :disabled="saving"
            />
            <button type="button" class="mini" :disabled="saving" @click="saveOverlayPort">
              保存
            </button>
          </div>
        </SettingRow>
      </template>

      <SettingOptions
        title="默认下载音质"
        desc="在曲目的「…」菜单里也能为单首歌临时选音质；平台没有这一档时会自动降级"
        :options="DOWNLOAD_QUALITY_OPTIONS"
        :model-value="offline.downloadQuality"
        @change="pickDownloadQuality"
      />

      <SettingRow title="下载目录">
        <template #desc>
          <span class="path" :title="config?.downloadDir ?? ''">
            {{ config?.downloadDir ?? '读取中…' }}
          </span>
        </template>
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
      </SettingRow>
    </div>
  </SettingSection>

  <ColorPickerDialog
    :visible="colorPickerOpen"
    :accent="currentColor"
    title="歌词颜色"
    @apply="onLyricColorApply"
    @close="colorPickerOpen = false"
  />
</template>

<style scoped>
.color-custom-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

/*
 * 没选自定义色时显示一圈彩虹，提示「这里可以选任意颜色」。
 *
 * 标题栏配色面板里的「自定义」用的是同一套渐变（`.swatch.is-rainbow`），
 * 两处符号保持一致。
 */
.color-dot {
  width: 12px;
  height: 12px;
  flex: none;
  border-radius: 50%;
  background: conic-gradient(#ff6b6b, #ffd166, #8bd17c, #8be9fd, #9aa8ff, #d5b8ff, #ff6b6b);
}

.overlay-url-row {
  width: 100%;
}

.overlay-url-row .text-input.overlay-url {
  flex: 1;
  width: auto;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 11px;
}

.inline .text-input.overlay-port {
  width: 100px;
}
</style>
