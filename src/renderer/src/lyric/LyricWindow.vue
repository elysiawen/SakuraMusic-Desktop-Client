<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type {
  DesktopConfig,
  DesktopConfigPatch,
  DesktopLyricState,
  DesktopLyricWord,
  LyricWordMode,
} from '@shared/ipc';
import AppIcon from '@/components/common/AppIcon.vue';
import { applyWordProgress } from '@/components/nowPlaying/shared/wordSweep';
import { PALETTES } from '@/stores/theme';
import { activeLineIndex } from '@/utils/lyric';

/**
 * 桌面歌词窗口（独立 BrowserWindow，透明置顶）。
 *
 * 数据全靠主进程转发的一帧帧快照：拿到「位置 + 时间戳」后本地自走，
 * 不与主窗口保持高频同步。鼠标穿透（锁定）由主进程按配置直接作用于窗口。
 */

const state = ref<DesktopLyricState | null>(null);
const prefs = ref<DesktopConfig | null>(null);
/** 鼠标是否停在歌词上：用来显示「占位边框 + 工具条」。 */
const hovered = ref(false);
/** 锁定后鼠标穿透，边框与工具条必须立刻收起（此时收不到 mouseleave）。 */
const locked = computed(() => prefs.value?.lyricLocked === true);
const showChrome = computed(() => hovered.value && !locked.value);
/** rAF 驱动的当前时刻，用来从快照位置推出实时位置。 */
const now = ref(Date.now());

let raf = 0;
const offs: Array<() => void> = [];

/** 调色盘：预设之外的整组备选色，按 8 列排布便于扫视。 */
const PALETTE_COLORS = [
  '#ffffff',
  '#ffe8f0',
  '#ffd8e4',
  '#ffecb3',
  '#e8f7d4',
  '#d4f4f7',
  '#dde3ff',
  '#f0e4ff',
  '#ff8fab',
  '#ff9f6e',
  '#ffd166',
  '#8bd17c',
  '#8be9fd',
  '#9aa8ff',
  '#d5b8ff',
  '#ff7b72',
  '#e2547a',
  '#d97838',
  '#c9a227',
  '#5aa84a',
  '#3fa7c4',
  '#5a6bd8',
  '#9a6ad8',
  '#c0392b',
  '#f5f5f5',
  '#cccccc',
  '#a0a0a0',
  '#757575',
  '#4d4d4d',
  '#2b2b2b',
  '#151515',
  '#000000',
];
const FONT_MIN = 16;
const FONT_MAX = 50;
const FONT_STEP = 2;

const fontSize = computed(() => prefs.value?.lyricFontSize ?? 32);
const lyricColor = computed(() => prefs.value?.lyricColor ?? '#ffffff');
/** 跟随主题：颜色用主窗口推来的主题主色，而不是 lyricColor。 */
const followTheme = computed(() => prefs.value?.lyricFollowTheme === true);
/** 实际渲染颜色。 */
const resolvedColor = computed(() =>
  followTheme.value ? state.value?.themeColor ?? lyricColor.value : lyricColor.value,
);
/** 逐字显示模式：显现（没唱到的透明）/ 垫底（整句半透明）。 */
const wordMode = computed<LyricWordMode>(() => prefs.value?.lyricWordMode ?? 'reveal');
/** 调色盘展开状态：鼠标移出窗口或锁定后自动收起。 */
const paletteOpen = ref(false);
/** 拖动滑块时先用本地值即时预览，松手后再落盘。 */
const opacityDraft = ref<number | null>(null);
const opacity = computed(() => opacityDraft.value ?? prefs.value?.lyricOpacity ?? 1);

const position = computed(() => {
  const snapshot = state.value;
  if (!snapshot) return 0;
  return snapshot.position + (snapshot.playing ? (now.value - snapshot.sentAt) / 1000 : 0);
});

const lines = computed(() => state.value?.lines ?? []);
/**
 * 当前行下标只在换行时变化，交给 rAF 单独更新。
 * 如果直接写成依赖 position 的 computed，模板会跟着 60fps 重渲染整行。
 */
const activeIndex = ref(-1);
const currentLine = computed(() =>
  activeIndex.value >= 0 ? lines.value[activeIndex.value] : undefined,
);

const hasTrack = computed(() => Boolean(state.value?.trackKey));
const showTrans = computed(() => prefs.value?.lyricShowTrans !== false);

const contentStyle = computed(() => ({
  fontSize: `${fontSize.value}px`,
  color: resolvedColor.value,
  // 逐字擦除的渐变需要具体色值，而文字本身会被裁成透明。
  '--lyric-color': resolvedColor.value,
  opacity: String(opacity.value),
}));

/** 还没到第一句时拿标题顶上，纯音乐/无歌词时也显示标题。 */
const currentText = computed(() => {
  if (!hasTrack.value) return '';
  return currentLine.value?.text || `${state.value?.title ?? ''}`;
});
const currentTrans = computed(() =>
  showTrans.value ? currentLine.value?.trans : undefined,
);

/**
 * 当前行的逐字时间轴。
 *
 * 上游给了 YRC/QRC 就用真实字级时间；只有按行 LRC 时按字符均分估算，
 * 否则大部分歌都只能整行静态显示，「逐字滚动」就等于没有。
 */
const currentWords = computed<DesktopLyricWord[]>(() => {
  const line = currentLine.value;
  if (!line) return [];
  if (line.words?.length) return line.words;
  const chars = Array.from(line.text ?? '');
  if (chars.length === 0) return [];
  const next = lines.value[activeIndex.value + 1];
  const start = line.time;
  // 长间奏别让一个字拖太久：对齐下一行，但封顶 6 秒。
  const end = Math.max(start + 0.4, Math.min(next?.time ?? start + 6, start + 6));
  const span = (end - start) / chars.length;
  return chars.map((text, index) => ({
    text,
    start: start + span * index,
    end: start + span * (index + 1),
  }));
});

/** 逐字元素容器：rAF 里逐帧写 --wp，不走响应式重渲染。 */
const wordsRef = ref<HTMLElement | null>(null);
/** 滚动视口与内容轨道：内容超出视口时让当前唱到的字保持在视野里。 */
const viewportRef = ref<HTMLElement | null>(null);
const trackRef = ref<HTMLElement | null>(null);
let scrollX = 0;
let scrollLine = -1;

function patch(config: DesktopConfigPatch): void {
  void window.sakura.updateConfig(config);
}

function changeFont(delta: number): void {
  const next = Math.min(FONT_MAX, Math.max(FONT_MIN, fontSize.value + delta));
  if (next !== fontSize.value) patch({ lyricFontSize: next });
}

function pickColor(value: string): void {
  // 手动选色即视为不再跟随主题。
  if (value !== lyricColor.value || followTheme.value) {
    patch({ lyricColor: value, lyricFollowTheme: false });
  }
}

/** 跟随主题：颜色交给主窗口推来的主题主色。 */
function pickFollowTheme(): void {
  if (!followTheme.value) patch({ lyricFollowTheme: true });
  paletteOpen.value = false;
}

/** 调色盘取色：选完顺手收起，避免挡住歌词。 */
function applyPaletteColor(value: string): void {
  pickColor(value);
  paletteOpen.value = false;
}

function setWordMode(mode: LyricWordMode): void {
  if (mode !== wordMode.value) patch({ lyricWordMode: mode });
}

function onOpacityInput(event: Event): void {
  opacityDraft.value = Number((event.target as HTMLInputElement).value) / 100;
}

function onOpacityCommit(event: Event): void {
  patch({ lyricOpacity: Number((event.target as HTMLInputElement).value) / 100 });
}

function lock(): void {
  // 穿透之后收不到 mouseleave，先手动把悬停态清掉，否则边框会一直挂在桌面上。
  hovered.value = false;
  paletteOpen.value = false;
  void window.sakura.updateConfig({ lyricLocked: true });
}

function close(): void {
  void window.sakura.updateConfig({ desktopLyric: false, lyricLocked: false });
}

function tick(): void {
  now.value = Date.now();
  const seconds = position.value;
  // 换行判断放这里：只在行号真的变化时触发响应式更新。
  const index = activeLineIndex(lines.value, seconds);
  if (index !== activeIndex.value) activeIndex.value = index;
  // 字内进度必须逐帧写；换行本身由上面更新 activeIndex 触发。
  const container = wordsRef.value;
  if (container && currentWords.value.length) {
    applyWordProgress(
      { time: 0, text: '', words: currentWords.value },
      seconds,
      Array.from(container.children) as HTMLElement[],
    );
  }
  syncScroll(seconds);
  raf = requestAnimationFrame(tick);
}

/**
 * 逐字滚动：整行超出窗口时，让当前唱到的字停在视口约 40% 处；
 * 短句不移动，保持居中。
 */
function syncScroll(seconds: number): void {
  const track = trackRef.value;
  const viewport = viewportRef.value;
  if (!track || !viewport) return;

  if (scrollLine !== activeIndex.value) {
    scrollLine = activeIndex.value;
    scrollX = 0;
  }

  const words = currentWords.value;
  const nodes = wordsRef.value?.children;
  const overflow = track.scrollWidth - viewport.clientWidth;
  let target = 0;
  if (words.length && nodes?.length && overflow > 0) {
    let index = 0;
    for (let i = 0; i < words.length; i += 1) {
      if (seconds >= (words[i]?.start ?? 0)) index = i;
      else break;
    }
    const node = nodes[index] as HTMLElement | undefined;
    if (node) {
      const center = node.offsetLeft + node.offsetWidth / 2;
      target = Math.min(overflow, Math.max(0, center - viewport.clientWidth * 0.4));
    }
  }

  // 缓动跟随，避免每唱一个字就跳一下。
  scrollX += (target - scrollX) * 0.18;
  if (Math.abs(target - scrollX) < 0.5) scrollX = target;
  track.style.transform = `translateX(${-scrollX}px)`;
}

onMounted(async () => {
  try {
    state.value = await window.sakura.lyric.getState();
  } catch {
    state.value = null;
  }
  try {
    prefs.value = await window.sakura.getConfig();
  } catch {
    prefs.value = null;
  }
  offs.push(
    window.sakura.lyric.onState((snapshot) => {
      state.value = snapshot;
    }),
    // 悬停由主进程按光标坐标判定：拖拽区会吞掉 DOM 的 mouseenter。
    window.sakura.lyric.onHover((value) => {
      hovered.value = value;
      // 光标离开窗口时没有「点外面」事件可听，只能靠悬停态收起调色盘。
      if (!value) paletteOpen.value = false;
    }),
    window.sakura.lyric.onPrefs((config) => {
      prefs.value = config;
      // 配置已经落盘并广播回来，本地预览值可以退场了。
      opacityDraft.value = null;
    }),
  );
  raf = requestAnimationFrame(tick);
});

onBeforeUnmount(() => {
  cancelAnimationFrame(raf);
  for (const off of offs) off();
});
</script>

<template>
  <div class="lyric-window" :class="{ active: showChrome }">
    <!-- 悬停时的占位框：明确显示这条歌词会占住多大的桌面空间。 -->
    <div class="frame" />

    <div class="stage" :style="contentStyle">
      <template v-if="hasTrack">
        <p class="line current">
          <span ref="viewportRef" class="viewport">
            <span ref="trackRef" class="track" :class="{ plain: !currentWords.length }">
              <span v-if="currentWords.length" ref="wordsRef" class="words" :class="wordMode">
                <span v-for="(word, index) in currentWords" :key="index" class="word">{{
                  word.text
                }}</span>
              </span>
              <template v-else>{{ currentText }}</template>
            </span>
          </span>
          <span v-if="currentTrans" class="trans">{{ currentTrans }}</span>
        </p>
      </template>
      <p v-else class="line placeholder">Sakura Music</p>
    </div>

    <div class="toolbar">
      <div class="group" title="字号">
        <button
          type="button"
          class="tool mini"
          :disabled="fontSize <= FONT_MIN"
          @click="changeFont(-FONT_STEP)"
        >
          A−
        </button>
        <span class="size">{{ fontSize }}</span>
        <button
          type="button"
          class="tool mini"
          :disabled="fontSize >= FONT_MAX"
          @click="changeFont(FONT_STEP)"
        >
          A+
        </button>
      </div>

      <div class="group" title="逐字显示方式">
        <button
          type="button"
          class="tool mini"
          :class="{ on: wordMode === 'reveal' }"
          title="显现：没唱到的字透明，唱到才出现"
          @click="setWordMode('reveal')"
        >
          显现
        </button>
        <button
          type="button"
          class="tool mini"
          :class="{ on: wordMode === 'dim' }"
          title="垫底：整句半透明歌词色，唱到的字点亮"
          @click="setWordMode('dim')"
        >
          垫底
        </button>
      </div>

      <label class="group" title="透明度">
        <span>透明度</span>
        <input
          type="range"
          min="20"
          max="100"
          step="5"
          :value="Math.round(opacity * 100)"
          @input="onOpacityInput"
          @change="onOpacityCommit"
        />
      </label>

      <div class="group" title="歌词颜色">
        <button
          v-for="item in PALETTES"
          :key="item.id"
          type="button"
          class="swatch"
          :class="{ active: item.accent === resolvedColor }"
          :style="{ background: item.accent }"
          :title="`歌词颜色：${item.name}`"
          @click="pickColor(item.accent)"
        />
        <button
          type="button"
          class="tool mini"
          :class="{ on: followTheme }"
          title="跟随主题：颜色随标题栏配色变化"
          @click="pickFollowTheme"
        >
          跟随
        </button>
        <button
          type="button"
          class="tool mini"
          :class="{ on: paletteOpen }"
          title="自定义颜色"
          @click="paletteOpen = !paletteOpen"
        >
          自定义
        </button>
      </div>

      <!-- 调色盘：自定义颜色时铺开一整组备选色。 -->
      <div v-if="paletteOpen" class="palette">
        <button
          v-for="color in PALETTE_COLORS"
          :key="color"
          type="button"
          class="swatch"
          :class="{ active: color === resolvedColor }"
          :style="{ background: color }"
          :title="color"
          @click="applyPaletteColor(color)"
        />
      </div>

      <button
        type="button"
        class="tool"
        title="锁定（鼠标穿透，可在托盘菜单或设置里解锁）"
        @click="lock"
      >
        <AppIcon name="lock" :size="13" />
        <span>锁定</span>
      </button>
      <button type="button" class="tool icon-only" title="关闭桌面歌词" @click="close">
        <AppIcon name="close" :size="13" />
      </button>
    </div>
  </div>
</template>

<style>
/* 歌词窗口整体透明：只让文字和悬停底板有颜色。 */
html,
body,
#app {
  margin: 0;
  background: transparent !important;
  overflow: hidden;
}
</style>

<style scoped>
.lyric-window {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 14px;
  /* 整个窗口都是拖把手，锁定后由主进程改为鼠标穿透。 */
  -webkit-app-region: drag;
  user-select: none;
  -webkit-user-select: none;
  cursor: move;
}

/*
 * 占位框：悬停时用一圈描边标出窗口真实占用的范围。
 * 以前是整个窗口铺一层深色底，范围不够直观；描边能看清边界，也不挡歌词。
 */
.frame {
  position: absolute;
  inset: 0;
  border: 1px solid rgba(255, 255, 255, 0.42);
  border-radius: 14px;
  background: rgba(0, 0, 0, 0.16);
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.12);
  opacity: 0;
  transition: opacity 0.15s ease;
  pointer-events: none;
}

.lyric-window.active .frame {
  opacity: 1;
}

.stage {
  /* 整行要能在窗口内横向滚动，stage 必须占满窗口宽度。 */
  width: 100%;
  box-sizing: border-box;
  padding: 12px 32px 12px 28px;
  text-align: center;
  line-height: 1.45;
  font-weight: 600;
  /* 任何壁纸下都要看得清：一层贴边投影 + 一层柔和光晕，别糊成黑边。 */
  text-shadow:
    0 1px 1px rgba(0, 0, 0, 0.7),
    0 0 8px rgba(0, 0, 0, 0.55);
  pointer-events: none;
}

.line {
  margin: 0;
  white-space: nowrap;
}

/* 滚动视口：超出即裁剪，内容轨道自己按唱到的字平移。 */
.viewport {
  display: block;
  max-width: 100%;
  overflow: hidden;
  /* 给上下光晕留空间，否则会被 overflow 裁掉一截；负边距保持占位不变。 */
  padding-block: 8px;
  margin-block: -8px;
}

.track {
  position: relative;
  display: block;
  width: max-content;
  margin-inline: auto;
  will-change: transform;
}

/* 没有字级时间轴/标题占位时不滚动，长文本按省略号收尾。 */
.track.plain {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

.line .trans {
  display: block;
  font-size: 0.62em;
  font-weight: 500;
  opacity: 0.85;
}

/*
 * 逐字点亮：每个字的 --wp 由 rAF 逐帧写入（0%→100%）。
 * 透明字也会被 text-shadow 描出暗影，所以整行改用 drop-shadow，只给点亮的字加描边。
 */
.words {
  text-shadow: none;
  filter: drop-shadow(0 1px 1px rgba(0, 0, 0, 0.7)) drop-shadow(0 0 8px rgba(0, 0, 0, 0.55));
}

.word {
  --wp: 0%;
  background-clip: text;
  -webkit-background-clip: text;
  color: transparent;
}

/* 显现：没唱到的字完全透明，唱到才出现，不留白底。 */
.words.reveal .word {
  background-image: linear-gradient(
    100deg,
    var(--lyric-color) calc(var(--wp) - 6%),
    transparent calc(var(--wp) + 10%)
  );
}

/* 垫底：整句先用半透明歌词色铺底，唱到的字点亮。 */
.words.dim .word {
  background-image: linear-gradient(
    100deg,
    var(--lyric-color) calc(var(--wp) - 6%),
    color-mix(in srgb, var(--lyric-color) 42%, transparent) calc(var(--wp) + 10%)
  );
}

.line.placeholder {
  opacity: 0.45;
  font-weight: 500;
}

.toolbar {
  position: absolute;
  top: 6px;
  right: 8px;
  display: flex;
  align-items: center;
  gap: 4px;
  opacity: 0;
  /* 不可见时别挡住拖拽：透明但还能命中点击的话，会误触右上角的按钮。 */
  pointer-events: none;
  transition: opacity 0.15s ease;
  -webkit-app-region: no-drag;
}

.lyric-window.active .toolbar {
  opacity: 1;
  pointer-events: auto;
}

.group {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 6px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.1);
  white-space: nowrap;
}

.group > span {
  font-size: 11px;
  color: rgba(255, 255, 255, 0.85);
}

.size {
  min-width: 18px;
  text-align: center;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: rgba(255, 255, 255, 0.85);
}

.toolbar button {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.16);
  color: #fff;
  font-size: 12px;
  cursor: pointer;
  -webkit-app-region: no-drag;
}

.toolbar button.mini {
  height: 20px;
  padding: 0 6px;
  font-size: 12px;
  line-height: 1;
}

/* 逐字显示模式：当前选中的一档高亮。 */
.toolbar button.mini.on {
  background: rgba(255, 255, 255, 0.36);
}

.toolbar button.icon-only {
  width: 24px;
  padding: 0;
}

.toolbar button:hover {
  background: rgba(255, 255, 255, 0.28);
}

.toolbar button:disabled {
  opacity: 0.35;
  cursor: default;
  background: rgba(255, 255, 255, 0.16);
}

.toolbar input[type='range'] {
  width: 84px;
  height: 14px;
  margin: 0;
  accent-color: #fff;
  cursor: pointer;
  -webkit-app-region: no-drag;
}

.toolbar button.swatch {
  width: 16px;
  height: 16px;
  padding: 0;
  border: 1px solid rgba(0, 0, 0, 0.3);
  border-radius: 50%;
}

.toolbar button.swatch.active {
  box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.9);
}

/* 调色盘：挂在工具条下方，8 列铺开，高度仍留在歌词窗口内。 */
.palette {
  position: absolute;
  top: 30px;
  right: 0;
  display: grid;
  grid-template-columns: repeat(8, 16px);
  gap: 4px;
  padding: 6px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 8px;
  background: rgba(18, 18, 22, 0.92);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
  -webkit-app-region: no-drag;
}

.palette button {
  width: 16px;
  height: 16px;
  padding: 0;
  border: 1px solid rgba(0, 0, 0, 0.35);
  border-radius: 50%;
  cursor: pointer;
  -webkit-app-region: no-drag;
}

.palette button.active {
  box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.9);
}
</style>
