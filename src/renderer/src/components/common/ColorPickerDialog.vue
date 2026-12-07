<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppIcon from '@/components/common/AppIcon.vue';

/**
 * 取色弹窗。
 *
 * 里面直接铺一个 HSV 调色盘（色相条 + 饱和度/明度方块），常驻显示。
 * 不用 `<input type="color">` 唤起系统面板：那个面板是模态的，会盖住
 * 弹窗，选完还得再回来点「应用」，来回两趟。
 *
 * 两种模式：
 * - **单色**（`pair = false`）：只出一个色值，歌词颜色用；
 * - **成对**（`pair = true`）：主色 + 按它自动推出来的次色，主题配色用。
 *   只让用户挑主色是故意的——同色系的渐变比让他挑两次省事，
 *   也不会搭出难看的组合。
 */
const props = withDefaults(
  defineProps<{
    visible: boolean;
    /** 当前主色，打开时作为草稿初值。 */
    accent: string;
    /** 标题。 */
    title?: string;
    /** 是否要第二个色值。 */
    pair?: boolean;
  }>(),
  { title: '自定义', pair: false },
);

const emit = defineEmits<{
  /** `accent2` 只在 `pair` 模式下有值。 */
  (event: 'apply', accent: string, accent2: string | null): void;
  (event: 'close'): void;
}>();

/* ---------------- 颜色换算 ---------------- */

interface Hsv {
  /** 色相 0–360。 */
  h: number;
  /** 饱和度 0–1。 */
  s: number;
  /** 明度 0–1。 */
  v: number;
}

const HEX_RE = /^#[0-9a-f]{6}$/i;

function hexToHsv(hex: string): Hsv {
  const raw = hex.replace('#', '');
  const r = parseInt(raw.slice(0, 2), 16) / 255;
  const g = parseInt(raw.slice(2, 4), 16) / 255;
  const b = parseInt(raw.slice(4, 6), 16) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;

  let h = 0;
  if (delta !== 0) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }

  return { h, s: max === 0 ? 0 : delta / max, v: max };
}

function hsvToHex({ h, s, v }: Hsv): string {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;

  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  const toHex = (value: number): string =>
    Math.round((value + m) * 255)
      .toString(16)
      .padStart(2, '0');

  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * 把颜色往白色混一点，得到同色系的浅色。
 *
 * 成对模式要两个色值（主色 + 渐变的另一端）。混 42% 这个比例是照着
 * 现有几套预设的观感调的：`#5b8cff → #8fb6ff` 差不多就是这个量。
 */
function lighten(hex: string): string {
  const raw = hex.replace('#', '');
  const mix = (channel: string): string => {
    const value = parseInt(channel, 16);
    return Math.round(value + (255 - value) * 0.42)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${mix(raw.slice(0, 2))}${mix(raw.slice(2, 4))}${mix(raw.slice(4, 6))}`;
}

/* ---------------- 状态 ---------------- */

/**
 * HSV 是拖拽时的真源，`draft` 是它的字符串投影。
 *
 * 为什么不用 hex 当唯一真源：hex 每个通道只有 256 级，来回换算会让
 * 拖到某个位置后色相跳一下。拖拽期间以 hsv 为准就不会抖。
 */
const hsv = ref<Hsv>(hexToHsv(props.accent));
const draft = ref(props.accent);

/** 输入框里的是不是合法色值。非法时「应用」按钮禁用，但不阻止继续编辑。 */
const valid = computed(() => HEX_RE.test(draft.value.trim()));

const previewAccent2 = computed(() => (valid.value ? lighten(draft.value.trim()) : '#ffffff'));

/** 色相条当前色，用作饱和度/明度方块的底色。 */
const hueColor = computed(() => hsvToHex({ h: hsv.value.h, s: 1, v: 1 }));

/**
 * 预览区上那两个字用什么颜色。
 *
 * 底色是用户自己选的，可能很亮（比如淡黄），白字会糊成一片。
 * 按亮度切黑白——和主题 store 里算 `--accent-contrast` 是同一个判据。
 */
const previewTextColor = computed(() => {
  if (!valid.value) return 'rgb(255 255 255 / 82%)';
  const raw = draft.value.trim().replace('#', '');
  const r = parseInt(raw.slice(0, 2), 16) / 255;
  const g = parseInt(raw.slice(2, 4), 16) / 255;
  const b = parseInt(raw.slice(4, 6), 16) / 255;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.6 ? 'rgb(16 21 31 / 72%)' : 'rgb(255 255 255 / 82%)';
});

/** 从 hsv 同步到 hex 输入框。拖拽时走这条。 */
function syncDraftFromHsv(): void {
  draft.value = hsvToHex(hsv.value);
}

/** 从 hex 同步到 hsv。用户手填或选预设时走这条。 */
function syncHsvFromHex(hex: string): void {
  hsv.value = hexToHsv(hex);
}

/* ---------------- 拖拽 ---------------- */

const svBox = ref<HTMLElement | null>(null);
const hueBar = ref<HTMLElement | null>(null);
const hexInput = ref<HTMLInputElement | null>(null);

/** 正在拖哪一根。null 表示没在拖。 */
const dragging = ref<'sv' | 'hue' | null>(null);

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function pickSv(event: PointerEvent): void {
  const box = svBox.value;
  if (!box) return;
  const rect = box.getBoundingClientRect();
  hsv.value = {
    ...hsv.value,
    s: clamp01((event.clientX - rect.left) / rect.width),
    // 方块里 y 轴朝下是「越来越暗」，所以取反。
    v: clamp01(1 - (event.clientY - rect.top) / rect.height),
  };
  syncDraftFromHsv();
}

function pickHue(event: PointerEvent): void {
  const bar = hueBar.value;
  if (!bar) return;
  const rect = bar.getBoundingClientRect();
  hsv.value = { ...hsv.value, h: clamp01((event.clientX - rect.left) / rect.width) * 360 };
  syncDraftFromHsv();
}

/**
 * 拖拽用 pointer 事件 + `setPointerCapture`。
 *
 * 用 mousemove 的话鼠标移出方块就断了，得按住拖到边角时特别别扭；
 * capture 之后指针在哪都能收到事件，松手才结束。
 */
function startDrag(kind: 'sv' | 'hue', event: PointerEvent): void {
  event.preventDefault();
  dragging.value = kind;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  if (kind === 'sv') pickSv(event);
  else pickHue(event);
}

function onDragMove(event: PointerEvent): void {
  if (dragging.value === 'sv') pickSv(event);
  else if (dragging.value === 'hue') pickHue(event);
}

function endDrag(): void {
  dragging.value = null;
}

function onHexInput(): void {
  const value = draft.value.trim();
  if (!HEX_RE.test(value)) return;
  syncHsvFromHex(value);
}

/* ---------------- 键盘微调 ---------------- */

/**
 * 方块和色相条都支持方向键。
 *
 * 只有拖拽的话，想精确调到某个值基本靠运气——方块上 1px 就是几个色阶。
 * 方向键按 1% 步进，按住 Shift 按 10% 走，和大多数取色器的手感一致。
 */
function onSvKeydown(event: KeyboardEvent): void {
  const step = event.shiftKey ? 0.1 : 0.01;
  let { s, v } = hsv.value;
  let handled = true;

  switch (event.key) {
    case 'ArrowLeft':
      s -= step;
      break;
    case 'ArrowRight':
      s += step;
      break;
    case 'ArrowUp':
      v += step;
      break;
    case 'ArrowDown':
      v -= step;
      break;
    default:
      handled = false;
  }

  if (!handled) return;
  event.preventDefault();
  hsv.value = { ...hsv.value, s: clamp01(s), v: clamp01(v) };
  syncDraftFromHsv();
}

function onHueKeydown(event: KeyboardEvent): void {
  const step = event.shiftKey ? 36 : 3.6;
  let h = hsv.value.h;
  let handled = true;

  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowDown':
      h -= step;
      break;
    case 'ArrowRight':
    case 'ArrowUp':
      h += step;
      break;
    default:
      handled = false;
  }

  if (!handled) return;
  event.preventDefault();
  // 色相是环形的，越过两端要绕回去，不是夹在 0–360。
  hsv.value = { ...hsv.value, h: (h + 360) % 360 };
  syncDraftFromHsv();
}

/* ---------------- 最近使用 ---------------- */

const RECENT_KEY = 'sakura.desktop.recentColors';
const RECENT_LIMIT = 8;

function loadRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) return [];
    return list
      .filter((item): item is string => typeof item === 'string' && HEX_RE.test(item))
      .slice(0, RECENT_LIMIT);
  } catch {
    return [];
  }
}

const recent = ref<string[]>(loadRecent());

/** 用了一个颜色就把它提到「最近」最前面。只记应用过的，不记拖拽中间态。 */
function rememberRecent(hex: string): void {
  const next = [hex, ...recent.value.filter((item) => item !== hex)].slice(0, RECENT_LIMIT);
  recent.value = next;
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // 写不进去就只留内存里的，不影响本次使用。
  }
}

/** 点「最近」里的某个色。 */
function pickSwatch(hex: string): void {
  draft.value = hex;
  syncHsvFromHex(hex);
}

function apply(): void {
  if (!valid.value) return;
  const accent = draft.value.trim().toLowerCase();
  rememberRecent(accent);
  emit('apply', accent, props.pair ? lighten(accent) : null);
}

function onKeydown(event: KeyboardEvent): void {
  if (!props.visible) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    emit('close');
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    apply();
  }
}

watch(
  () => props.visible,
  async (visible) => {
    if (!visible) return;
    // 每次打开都从当前生效的颜色开始，而不是上次的草稿。
    draft.value = props.accent;
    syncHsvFromHex(props.accent);
    await nextTick();
    hexInput.value?.select();
  },
);

onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="overlay" @click.self="emit('close')">
      <div class="dialog glass-strong" role="dialog" aria-modal="true" :aria-label="title">
        <header class="dialog-head">
          <div>
            <p class="eyebrow">配色</p>
            <h2>{{ title }}</h2>
          </div>
          <button type="button" class="btn-icon" aria-label="关闭" @click="emit('close')">
            <AppIcon name="close" :size="15" />
          </button>
        </header>

        <!--
          调色盘常驻：色相条 + 饱和度/明度方块。
          两个都是 pointer 拖拽，指针移出边界也不断（用了 setPointerCapture）；
          方向键可以微调，Shift 加速。
        -->
        <div
          ref="svBox"
          class="sv-box"
          :style="{ background: hueColor }"
          role="slider"
          tabindex="0"
          aria-label="饱和度和明度"
          :aria-valuetext="`饱和度 ${Math.round(hsv.s * 100)}%，明度 ${Math.round(hsv.v * 100)}%`"
          @pointerdown="startDrag('sv', $event)"
          @pointermove="onDragMove"
          @pointerup="endDrag"
          @pointercancel="endDrag"
          @keydown="onSvKeydown"
        >
          <span class="sv-white" />
          <span class="sv-black" />
          <span
            class="sv-thumb"
            :style="{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%` }"
          />
        </div>

        <div
          ref="hueBar"
          class="hue-bar"
          role="slider"
          tabindex="0"
          aria-label="色相"
          :aria-valuenow="Math.round(hsv.h)"
          aria-valuemin="0"
          aria-valuemax="360"
          @pointerdown="startDrag('hue', $event)"
          @pointermove="onDragMove"
          @pointerup="endDrag"
          @pointercancel="endDrag"
          @keydown="onHueKeydown"
        >
          <span class="hue-thumb" :style="{ left: `${(hsv.h / 360) * 100}%` }" />
        </div>

        <!--
          最近用过：只记点过「应用」的颜色，拖拽中间态不进列表——
          否则拖一次就塞进去十几个近似色，反而没法用。
        -->
        <div v-if="recent.length" class="recent">
          <span class="recent-label">最近</span>
          <button
            v-for="item in recent"
            :key="item"
            type="button"
            class="recent-chip"
            :class="{ active: draft.trim().toLowerCase() === item }"
            :style="{ background: item }"
            :title="item"
            :aria-label="`使用颜色 ${item}`"
            @click="pickSwatch(item)"
          />
        </div>

        <!--
          预览块：显示当前色值本身，成对模式下是渐变。
          改色靠上面的调色盘，这里只负责让用户看清选了什么。
        -->
        <div
          class="preview"
          :style="{
            background: valid
              ? pair
                ? `linear-gradient(135deg, ${draft.trim()}, ${previewAccent2})`
                : draft.trim()
              : '#888',
            color: previewTextColor,
          }"
        >
          <span>{{ valid ? draft.trim().toLowerCase() : '—' }}</span>
        </div>

        <label class="picker">
          <span class="picker-label">{{ pair ? '主色' : '颜色' }}</span>
          <input
            ref="hexInput"
            v-model="draft"
            class="picker-hex"
            type="text"
            maxlength="7"
            placeholder="#rrggbb"
            spellcheck="false"
            @input="onHexInput"
          />
        </label>

        <p v-if="pair" class="hint">另一个渐变色会按主色自动配，不用单独挑。</p>

        <div class="actions">
          <button type="button" class="btn-cancel" @click="emit('close')">取消</button>
          <button type="button" class="btn-confirm" :disabled="!valid" @click="apply">应用</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-overlay);
  display: grid;
  place-items: center;
  padding: 24px;
  background: color-mix(in srgb, var(--bg) 62%, transparent);
  backdrop-filter: blur(6px);
}

.dialog {
  display: flex;
  /* 340px 能放下 12 个色块一行；再窄色板就换行了，看着碎。 */
  width: min(340px, 100%);
  flex-direction: column;
  gap: 11px;
  padding: 20px;
  border-radius: var(--radius-xl);
  animation: fade-up var(--dur) var(--ease);
}

.dialog-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.dialog-head .eyebrow {
  margin: 0 0 2px;
  color: var(--accent);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.12em;
}

.dialog-head h2 {
  font-size: 17px;
  font-weight: 700;
}

/* ---------------- 调色盘 ---------------- */

/*
 * 饱和度 / 明度方块。
 *
 * 底色是纯色相，上面叠两层渐变：白 → 透明（左到右加饱和）、
 * 透明 → 黑（上到下降明度）。这是 HSV 方块的标准画法，
 * 比画 canvas 省事，也不用处理重绘。
 */
.sv-box {
  position: relative;
  overflow: hidden;
  height: 132px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  cursor: crosshair;
  touch-action: none;
}

.sv-white,
.sv-black {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.sv-white {
  background: linear-gradient(to right, #fff, transparent);
}

.sv-black {
  background: linear-gradient(to bottom, transparent, #000);
}

.sv-thumb {
  position: absolute;
  width: 13px;
  height: 13px;
  border: 2px solid #fff;
  border-radius: 50%;
  box-shadow: 0 0 0 1px rgb(0 0 0 / 35%);
  pointer-events: none;
  transform: translate(-50%, -50%);
}

/* 色相条：七段渐变，两端都是红，拖动时色相无缝循环。 */
.hue-bar {
  position: relative;
  height: 12px;
  border-radius: 999px;
  cursor: pointer;
  touch-action: none;
  background: linear-gradient(
    to right,
    #f00 0%,
    #ff0 16.66%,
    #0f0 33.33%,
    #0ff 50%,
    #00f 66.66%,
    #f0f 83.33%,
    #f00 100%
  );
}

.hue-thumb {
  position: absolute;
  top: 50%;
  width: 12px;
  height: 12px;
  border: 2px solid #fff;
  border-radius: 50%;
  box-shadow: 0 0 0 1px rgb(0 0 0 / 35%);
  pointer-events: none;
  transform: translate(-50%, -50%);
}

/* 键盘聚焦时才画环：鼠标点进去也画一圈会显得脏。 */
.sv-box:focus-visible,
.hue-bar:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--accent) 60%, transparent);
  outline-offset: 2px;
}

/* ---------------- 最近使用 ---------------- */

.recent {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.recent-label {
  flex: none;
  color: var(--text-faint);
  font-size: 10.5px;
  font-weight: 650;
}

.recent-chip {
  width: 20px;
  height: 20px;
  flex: none;
  border-radius: 6px;
  box-shadow: inset 0 0 0 1px rgb(255 255 255 / 16%);
  transition: transform var(--dur-fast) var(--ease);
}

.recent-chip:hover {
  transform: scale(1.12);
}

/*
 * 当前色：外圈描一道 accent 环。
 * 用 `outline` 而不是 `border`——border 会挤压色块本身的大小，
 * 一排色块就会跟着轻微跳动。
 */
.recent-chip.active {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

/* ---------------- 预览与输入 ---------------- */

.preview {
  display: grid;
  height: 46px;
  place-items: center;
  border-radius: var(--radius-md);
  /* 颜色由内联 style 给：底色和文字色都要按用户选的值算。 */
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
}

.picker {
  display: flex;
  align-items: center;
  gap: 10px;
}

.picker-label {
  flex: none;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 650;
}

.picker-hex {
  width: 100%;
  padding: 7px 9px;
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--surface);
  color: var(--text);
  font-family: var(--font-mono, monospace);
  font-size: 12px;
}

.picker-hex:focus {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  outline: none;
}

.hint {
  margin: 0;
  color: var(--text-faint);
  font-size: 11px;
  line-height: 1.6;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 2px;
}

.btn-cancel,
.btn-confirm {
  height: 32px;
  padding: 0 15px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-size: 12px;
  font-weight: 650;
  transition:
    border-color var(--dur) var(--ease),
    filter var(--dur) var(--ease);
}

.btn-cancel {
  color: var(--text-muted);
}

.btn-cancel:hover {
  border-color: var(--border-strong);
  color: var(--text);
}

.btn-confirm {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-contrast);
}

.btn-confirm:hover:not(:disabled) {
  filter: brightness(1.06);
}

.btn-confirm:disabled {
  opacity: 0.55;
  cursor: default;
}
</style>
