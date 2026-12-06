<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import SettingOptions from '@/components/settings/SettingOptions.vue';
import SettingRow from '@/components/settings/SettingRow.vue';
import SettingSection from '@/components/settings/SettingSection.vue';
import SettingSlider from '@/components/settings/SettingSlider.vue';
import SettingSwitch from '@/components/settings/SettingSwitch.vue';
import { QUALITY_LABEL } from '@/api/types';
import { useSettings } from '@/composables/useSettings';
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

/** 歌词颜色预设直接用主题的六套主色，和标题栏配色一一对应。 */
const LYRIC_COLOR_OPTIONS = PALETTES.map((item) => ({ value: item.accent, label: item.name }));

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

function pickLyricColor(value: string, label: string): void {
  // 手动选色即视为不再跟随主题。
  if (config.value?.lyricColor === value && config.value?.lyricFollowTheme !== true) return;
  void patch({ lyricColor: value, lyricFollowTheme: false }, `歌词颜色：${label}`);
}

function pickFollowTheme(): void {
  if (config.value?.lyricFollowTheme === true) return;
  colorPanelOpen.value = false;
  void patch({ lyricFollowTheme: true }, '歌词颜色：跟随主题');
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

// 和原实现一致：挂载后才开始监听，卸载时移除。
// 写在 setup 顶层会在组件还没进 DOM 时就注册，虽然回调里有提前返回兜着，
// 但「点了外面就关」在挂载前本来也无从谈起。
onMounted(() => {
  document.addEventListener('mousedown', closeColorPanelOutside);
});

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', closeColorPanelOutside);
});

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

      <SettingSwitch
        v-if="isWindows"
        title="任务栏预览"
        desc="鼠标悬到任务栏图标上时，显示封面卡片与上一首 / 播放 / 下一首按钮"
        :checked="config?.taskbarPreview ?? true"
        :disabled="saving"
        @change="toggleTaskbarPreview"
      />

      <!-- 桌面歌词关掉时，下面这些细节设置没有意义，一并收起。 -->
      <template v-if="config?.desktopLyric">
        <SettingSwitch
          title="锁定桌面歌词"
          desc="锁定后鼠标穿透、不再遮挡操作；可从托盘菜单或这里解锁"
          :checked="config?.lyricLocked ?? false"
          :disabled="saving"
          @change="toggleLyricLocked"
        />

        <SettingSwitch
          title="双行显示"
          desc="同时显示当前句和下一句；关闭后只显示当前句"
          :checked="config?.lyricTwoLine ?? false"
          :disabled="saving"
          @change="toggleLyricTwoLine"
        />

        <SettingSlider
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
        </SettingRow>

        <SettingSwitch
          title="显示歌词翻译"
          desc="歌曲带翻译时在原词下方小字显示"
          :checked="config?.lyricShowTrans ?? true"
          :disabled="saving"
          @change="toggleLyricTrans"
        />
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
</template>

<style scoped>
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

/* 没选自定义色时显示一圈彩虹，提示「这里可以选任意颜色」。 */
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
  overflow: hidden;
  width: 46px;
  height: 46px;
  flex: none;
  border: 1px solid var(--border);
  border-radius: 10px;
  cursor: pointer;
}

/* 真正的取色器铺满色块，点哪儿都能唤起系统面板。 */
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
  min-width: 0;
  flex: 1;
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
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  outline: none;
}

.color-panel__apply {
  height: 28px;
  align-self: flex-end;
}
</style>
