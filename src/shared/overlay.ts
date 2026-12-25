/**
 * OBS 叠加层的外观配置（跨进程 + 浏览器自定义页共用）。
 *
 * 全部字段都有默认值，主进程与浏览器编辑页都走 `sanitizeOverlayConfig`
 * 做白名单清洗，避免手改配置或异常请求把脏值带进渲染。
 */

export type OverlayLayout = 'row' | 'column';

export type OverlayFont = 'system' | 'serif' | 'mono' | 'rounded';

export type OverlayPosition =
  | 'bottom-center'
  | 'bottom-left'
  | 'bottom-right'
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'center';

/** 文字阴影强度：无 / 柔和 / 强烈（强烈带深色描边，浅色背景上也看得清）。 */
export type OverlayTextShadow = 'none' | 'soft' | 'strong';

/** 文字排版：分行（歌名在上、歌手/专辑在下）/ 同排（歌名 · 歌手 · 专辑一行）。 */
export type OverlayTextLayout = 'stack' | 'inline';

/** 文字分隔符。 */
export type OverlayTextSeparator = 'dot' | 'dash' | 'slash' | 'bar' | 'space' | 'none';

/** 切歌 / 显隐时的出入场动画类型（大类）；`none` 表示不做动画。 */
export type OverlayAnimation =
  | 'none'
  | 'float'
  | 'fade'
  | 'slide'
  | 'zoom'
  | 'bounce'
  | 'swing'
  | 'rotate'
  | 'blur'
  | 'flip';

/**
 * 动作方向：入场从该侧进入，离场回到该侧。
 * 只有浮入 / 滑动 / 弹跳 / 翻转支持方向，其余动画会忽略这个字段。
 */
export type OverlayAnimationDirection = 'left' | 'right' | 'top' | 'bottom';

/**
 * 编辑模式，两种模式互不混用：
 * - `simple`：表单设置生效，并追加 simpleCss（简单模式底部的追加 CSS）；
 * - `advanced`：表单设置全部不生效，只使用 advancedCss（纯手写 CSS）。
 */
export type OverlayCssMode = 'simple' | 'advanced';

export interface OverlayConfig {
  /** 卡片排列方向：横向（封面左、文字右）/ 竖向（海报式）。 */
  layout: OverlayLayout;
  /** 在浏览器源里的对齐位置。 */
  position: OverlayPosition;
  /** 水平微调偏移（px，负值向左、正值向右）。 */
  offsetX: number;
  /** 垂直微调偏移（px，负值向上、正值向下）。 */
  offsetY: number;
  /** 通栏：卡片撑满浏览器源宽度，适合底部字幕条。 */
  fullWidth: boolean;
  /** 主色（进度条等强调色）；跟随主题时忽略。 */
  accent: string;
  /** 是否跟随播放器主题主色。 */
  followTheme: boolean;
  /** 文字颜色。 */
  textColor: string;
  /** 卡片背景色。 */
  bgColor: string;
  /** 卡片背景不透明度（0~1）；0 = 完全透明。 */
  bgOpacity: number;
  /** 毛玻璃模糊半径（px）；0 = 关闭。 */
  blur: number;
  /** 卡片圆角（px）。 */
  radius: number;
  /** 是否显示卡片边框。 */
  border: boolean;
  /** 是否显示卡片阴影。 */
  shadow: boolean;
  /** 文字阴影强度（浅色 / 白色背景上提升可读性）。 */
  textShadow: OverlayTextShadow;
  /** 文字排版：分行 / 同排。 */
  textLayout: OverlayTextLayout;
  /** 文字之间的分隔符（歌手与专辑之间、同排时歌名与歌手之间）。 */
  textSeparator: OverlayTextSeparator;
  /** 同排模式下歌名与歌手之间的间距（px，未乘缩放）。 */
  textGap: number;
  /** 出入场动画效果（切歌时先按旧内容退场，再换新内容入场）。 */
  animation: OverlayAnimation;
  /** 动作方向：从哪一侧进出；仅浮入 / 滑动 / 弹跳 / 翻转生效。 */
  animationDirection: OverlayAnimationDirection;
  /** 整体缩放（0.6~2），按比例作用于字号、封面与间距。 */
  scale: number;
  font: OverlayFont;
  /** 标题字号（px，未乘缩放）。 */
  titleSize: number;
  /** 歌手/专辑字号（px，未乘缩放）。 */
  artistSize: number;
  showCover: boolean;
  /** 封面尺寸（px，未乘缩放）。 */
  coverSize: number;
  /** 圆形封面。 */
  coverRound: boolean;
  /** 封面旋转（暂停时自动停转）。 */
  spinCover: boolean;
  showArtist: boolean;
  showAlbum: boolean;
  showProgress: boolean;
  showTimes: boolean;
  /** 暂停播放时隐藏卡片，继续播放后重新显示。 */
  hideOnPause: boolean;
  /** 当前生效的编辑模式：简单（表单）/ 高级（纯 CSS）。 */
  cssMode: OverlayCssMode;
  /** 简单模式追加的 CSS（追加在表单样式之后，最长 8192 字符）。 */
  customCss: string;
  /** 高级模式手写的 CSS（仅高级模式生效，最长 16384 字符）。 */
  advancedCss: string;
  /** 用户自己保存的简单模式预设（表单快照）。 */
  simplePresets: OverlaySimplePreset[];
  /** 用户自己保存的高级模式预设（纯 CSS）。 */
  advancedPresets: OverlayAdvancedPreset[];
}

export interface OverlaySimplePreset {
  id: string;
  label: string;
  /** 表单配置快照；应用时保留当前 CSS 与模式。 */
  config: OverlayConfig;
}

export interface OverlayAdvancedPreset {
  id: string;
  label: string;
  css: string;
}

/**
 * 高级模式的默认模板：高级模式下基础样式表整体停用，页面没有任何内置样式，
 * 这份完整可运行的 CSS 会默认填进编辑器作为起点，用户可以任意修改或全部删空。
 */
export const DEFAULT_ADVANCED_CSS = `:root {
  /* --theme 由播放器实时写入（跟随主题主色）；--accent 默认取主题色，也可改成固定颜色 */
  --accent: var(--theme, #5b8cff);
  --text: #ffffff;
  --bg: rgba(14, 17, 27, 0.62);
  --radius: 18px;
}

* { box-sizing: border-box; }

html, body {
  margin: 0;
  width: 100%;
  height: 100%;
  background: transparent;
  overflow: hidden;
  font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
}

body {
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding: 12px;
}

.card {
  position: relative;
  display: flex;
  align-items: center;
  gap: 14px;
  max-width: 100%;
  padding: 12px 18px 12px 12px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: var(--radius);
  background: var(--bg);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.32);
  color: var(--text);
}

.card[hidden] { display: none; }

.cover-wrap {
  position: relative;
  width: 64px;
  height: 64px;
  flex: none;
  border-radius: 12px;
  overflow: hidden;
  background: linear-gradient(135deg, #2b3145, #171b28);
}

.cover-wrap img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.cover-wrap img[hidden] { display: none; }

.cover-fallback {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: rgba(255, 255, 255, 0.55);
  font-size: 28px;
}

.cover-fallback[hidden] { display: none; }

.meta {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 4px;
}

.lines {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 4px;
}

.sep { display: none; }

.title {
  overflow: hidden;
  font-size: 19px;
  font-weight: 700;
  line-height: 1.3;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.artist {
  overflow: hidden;
  font-size: 13px;
  line-height: 1.4;
  white-space: nowrap;
  text-overflow: ellipsis;
  opacity: 0.76;
}

.artist[hidden] { display: none; }

.progress {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
}

.progress[hidden] { display: none; }

.bar-track {
  width: 200px;
  height: 4px;
  overflow: hidden;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.18);
}

.bar {
  width: 0%;
  height: 100%;
  border-radius: inherit;
  background: var(--accent);
}

.times {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  opacity: 0.62;
}
`;

/** 内置高级预设都是「完整模板 + 局部效果」，高级模式下可直接独立运行。 */
function advancedPreset(id: string, label: string, extraCss: string): OverlayAdvancedPreset {
  return { id, label, css: DEFAULT_ADVANCED_CSS + '\n' + extraCss };
}

/** 高级模式的内置 CSS 预设（完整可运行的纯手写 CSS 示例）。 */
export const ADVANCED_PRESETS: OverlayAdvancedPreset[] = [
  advancedPreset(
    'glow-card',
    '霓虹发光卡片',
    `.card {\n  box-shadow:\n    0 0 0 1px color-mix(in srgb, var(--accent) 70%, transparent),\n    0 0 28px color-mix(in srgb, var(--accent) 55%, transparent);\n}\n`
  ),
  advancedPreset(
    'cover-halo',
    '封面光环',
    `.cover-wrap {\n  box-shadow:\n    0 0 0 2px color-mix(in srgb, var(--accent) 60%, transparent),\n    0 0 26px color-mix(in srgb, var(--accent) 50%, transparent);\n}\n`
  ),
  advancedPreset(
    'shine-title',
    '流光歌名',
    `.title {\n  background: linear-gradient(90deg, #fff, var(--accent), #fff);\n  background-size: 200% 100%;\n  -webkit-background-clip: text;\n  background-clip: text;\n  color: transparent;\n  animation: title-shine 4s linear infinite;\n}\n@keyframes title-shine {\n  to { background-position: -200% 0; }\n}\n`
  ),
  advancedPreset(
    'flow-bar',
    '进度条流光',
    `.bar {\n  background: linear-gradient(90deg, var(--accent), #fff, var(--accent));\n  background-size: 200% 100%;\n  animation: bar-flow 2s linear infinite;\n}\n@keyframes bar-flow {\n  to { background-position: -200% 0; }\n}\n`
  ),
  advancedPreset(
    'gradient-border',
    '渐变描边卡片',
    `.card::before {\n  content: '';\n  position: absolute;\n  inset: 0;\n  border-radius: inherit;\n  padding: 1px;\n  background: linear-gradient(135deg, var(--accent), transparent 45%, transparent 55%, var(--accent));\n  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);\n  -webkit-mask-composite: xor;\n  mask-composite: exclude;\n  pointer-events: none;\n}\n`
  ),
  advancedPreset(
    'bob-note',
    '跳动小音符',
    `.card::after {\n  content: '♪';\n  margin-left: 6px;\n  color: var(--accent);\n  font-size: 1.2em;\n  animation: note-bob 0.8s ease-in-out infinite alternate;\n}\n@keyframes note-bob {\n  to { transform: translateY(-5px); }\n}\n`
  ),
];

export function defaultOverlayConfig(): OverlayConfig {
  return {
    layout: 'row',
    position: 'bottom-center',
    offsetX: 0,
    offsetY: 0,
    fullWidth: false,
    accent: '#5b8cff',
    followTheme: true,
    textColor: '#ffffff',
    bgColor: '#0e111b',
    bgOpacity: 0.62,
    blur: 16,
    radius: 18,
    border: true,
    shadow: true,
    textShadow: 'none',
    textLayout: 'stack',
    textSeparator: 'dot',
    textGap: 10,
    animation: 'float',
    animationDirection: 'bottom',
    scale: 1,
    font: 'system',
    titleSize: 19,
    artistSize: 13,
    showCover: true,
    coverSize: 64,
    coverRound: false,
    spinCover: false,
    showArtist: true,
    showAlbum: true,
    showProgress: true,
    showTimes: true,
    hideOnPause: false,
    cssMode: 'simple',
    customCss: '',
    advancedCss: DEFAULT_ADVANCED_CSS,
    simplePresets: [],
    advancedPresets: [],
  };
}

export interface OverlayPreset {
  id: string;
  label: string;
  config: OverlayConfig;
}

function preset(overrides: Partial<OverlayConfig>): OverlayConfig {
  return { ...defaultOverlayConfig(), ...overrides };
}

/** 预设组合：浏览器自定义页一键套用，用户仍可在其后继续微调。 */
export const OVERLAY_PRESETS: OverlayPreset[] = [
  { id: 'card', label: '毛玻璃卡片', config: preset({}) },
  {
    id: 'bar',
    label: '底部字幕条',
    config: preset({
      fullWidth: true,
      bgOpacity: 0.66,
      radius: 16,
      border: false,
      showAlbum: false,
      showTimes: false,
      coverSize: 48,
      titleSize: 17,
      artistSize: 12,
      textLayout: 'inline',
      textSeparator: 'dash',
      animation: 'slide',
      animationDirection: 'bottom',
    }),
  },
  {
    id: 'minimal',
    label: '极简文字',
    config: preset({
      bgOpacity: 0,
      blur: 0,
      radius: 0,
      border: false,
      shadow: false,
      showCover: false,
      showTimes: false,
      textShadow: 'strong',
      titleSize: 25,
      artistSize: 14,
    }),
  },
  {
    id: 'vinyl',
    label: '黑胶唱片',
    config: preset({
      bgOpacity: 0,
      blur: 0,
      radius: 0,
      border: false,
      shadow: false,
      coverRound: true,
      spinCover: true,
      coverSize: 86,
      showTimes: false,
      textShadow: 'strong',
    }),
  },
  {
    id: 'poster',
    label: '竖版海报',
    config: preset({
      layout: 'column',
      position: 'center',
      coverSize: 132,
      titleSize: 18,
      artistSize: 12,
      showTimes: false,
      radius: 20,
      bgOpacity: 0.62,
      blur: 16,
      border: true,
      shadow: true,
    }),
  },
  {
    id: 'neon',
    label: '霓虹舞台',
    config: preset({
      accent: '#b36bff',
      followTheme: false,
      textColor: '#f3e9ff',
      bgColor: '#12081f',
      bgOpacity: 0.55,
      blur: 10,
      radius: 22,
      coverRound: true,
      coverSize: 72,
      showTimes: false,
      textShadow: 'strong',
      titleSize: 22,
      artistSize: 13,
      font: 'rounded',
      scale: 1.05,
      animation: 'swing',
    }),
  },
];

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function hexColor(value: unknown, fallback: string): string {
  const text = String(value ?? '');
  return HEX_COLOR.test(text) ? text.toLowerCase() : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function sanitizeOverlayConfig(raw: unknown): OverlayConfig {
  return sanitizeConfig(raw, true);
}

const MAX_USER_PRESETS = 25;

function sanitizePresetId(value: unknown, index: number, prefix: string): string {
  const text = String(value ?? '');
  return /^[a-z0-9-]{1,40}$/i.test(text) ? text : `${prefix}-${index}`;
}

function sanitizePresetLabel(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim().slice(0, 24) : '';
  return text || fallback;
}

/**
 * 递归清洗：预设里嵌套的配置不再继续带预设列表（避免无限嵌套），
 * 应用预设时由前端保留当前 CSS 与模式。
 */
function sanitizeConfig(raw: unknown, allowPresets: boolean): OverlayConfig {
  const fallback = defaultOverlayConfig();
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<OverlayConfig>;

  const layout: OverlayLayout = input.layout === 'column' ? 'column' : 'row';
  const font: OverlayFont =
    input.font === 'serif' || input.font === 'mono' || input.font === 'rounded'
      ? input.font
      : 'system';
  const positions: OverlayPosition[] = [
    'bottom-center',
    'bottom-left',
    'bottom-right',
    'top-left',
    'top-center',
    'top-right',
    'center',
  ];
  const position = positions.includes(input.position as OverlayPosition)
    ? (input.position as OverlayPosition)
    : fallback.position;

  const shadows: OverlayTextShadow[] = ['none', 'soft', 'strong'];
  const textShadow = shadows.includes(input.textShadow as OverlayTextShadow)
    ? (input.textShadow as OverlayTextShadow)
    : fallback.textShadow;

  const animations: OverlayAnimation[] = [
    'none',
    'float',
    'fade',
    'slide',
    'zoom',
    'bounce',
    'swing',
    'rotate',
    'blur',
    'flip',
  ];
  const rawAnimation = String(input.animation ?? '');
  const animation: OverlayAnimation = animations.includes(rawAnimation as OverlayAnimation)
    ? (rawAnimation as OverlayAnimation)
    : fallback.animation;

  const directions: OverlayAnimationDirection[] = ['left', 'right', 'top', 'bottom'];
  // 没有方向字段的配置：横滑保持原来「从右侧进入」的手感，其余用默认方向。
  const fallbackDirection: OverlayAnimationDirection =
    animation === 'slide' ? 'right' : fallback.animationDirection;
  const rawDirection = input.animationDirection;
  const animationDirection: OverlayAnimationDirection = directions.includes(
    rawDirection as OverlayAnimationDirection,
  )
    ? (rawDirection as OverlayAnimationDirection)
    : fallbackDirection;

  const textLayout: OverlayTextLayout = input.textLayout === 'inline' ? 'inline' : 'stack';
  const separators: OverlayTextSeparator[] = ['dot', 'dash', 'slash', 'bar', 'space', 'none'];
  const textSeparator = separators.includes(input.textSeparator as OverlayTextSeparator)
    ? (input.textSeparator as OverlayTextSeparator)
    : fallback.textSeparator;

  return {
    layout,
    position,
    offsetX: Math.round(clampNumber(input.offsetX, -500, 500, fallback.offsetX)),
    offsetY: Math.round(clampNumber(input.offsetY, -500, 500, fallback.offsetY)),
    fullWidth: bool(input.fullWidth, fallback.fullWidth),
    accent: hexColor(input.accent, fallback.accent),
    followTheme: bool(input.followTheme, fallback.followTheme),
    textColor: hexColor(input.textColor, fallback.textColor),
    bgColor: hexColor(input.bgColor, fallback.bgColor),
    bgOpacity: round2(clampNumber(input.bgOpacity, 0, 1, fallback.bgOpacity)),
    blur: Math.round(clampNumber(input.blur, 0, 40, fallback.blur)),
    radius: Math.round(clampNumber(input.radius, 0, 40, fallback.radius)),
    border: bool(input.border, fallback.border),
    shadow: bool(input.shadow, fallback.shadow),
    textShadow,
    textLayout,
    textSeparator,
    textGap: Math.round(clampNumber(input.textGap, 0, 40, fallback.textGap)),
    animation,
    animationDirection,
    scale: round2(clampNumber(input.scale, 0.6, 2, fallback.scale)),
    font,
    titleSize: Math.round(clampNumber(input.titleSize, 14, 48, fallback.titleSize)),
    artistSize: Math.round(clampNumber(input.artistSize, 10, 32, fallback.artistSize)),
    showCover: bool(input.showCover, fallback.showCover),
    coverSize: Math.round(clampNumber(input.coverSize, 40, 200, fallback.coverSize)),
    coverRound: bool(input.coverRound, fallback.coverRound),
    spinCover: bool(input.spinCover, fallback.spinCover),
    showArtist: bool(input.showArtist, fallback.showArtist),
    showAlbum: bool(input.showAlbum, fallback.showAlbum),
    showProgress: bool(input.showProgress, fallback.showProgress),
    showTimes: bool(input.showTimes, fallback.showTimes),
    hideOnPause: bool(input.hideOnPause, fallback.hideOnPause),
    cssMode: input.cssMode === 'advanced' ? 'advanced' : 'simple',
    customCss:
      typeof input.customCss === 'string'
        ? input.customCss.slice(0, MAX_CUSTOM_CSS_LENGTH)
        : fallback.customCss,
    // 嵌套在简单模式预设里的配置不需要带高级模式 CSS，避免预设体积无谓膨胀。
    advancedCss: allowPresets
      ? typeof input.advancedCss === 'string'
        ? input.advancedCss.slice(0, MAX_ADVANCED_CSS_LENGTH)
        : fallback.advancedCss
      : '',
    simplePresets: (() => {
      if (!allowPresets || !Array.isArray(input.simplePresets)) return [];
      const list: OverlaySimplePreset[] = [];
      input.simplePresets.slice(0, MAX_USER_PRESETS).forEach((item, index) => {
        if (!item || typeof item !== 'object') return;
        const presetInput = item as Partial<OverlaySimplePreset>;
        list.push({
          id: sanitizePresetId(presetInput.id, index, 'simple'),
          label: sanitizePresetLabel(presetInput.label, `我的预设 ${index + 1}`),
          config: sanitizeConfig(presetInput.config, false),
        });
      });
      return list;
    })(),
    advancedPresets: (() => {
      if (!allowPresets || !Array.isArray(input.advancedPresets)) return [];
      const list: OverlayAdvancedPreset[] = [];
      input.advancedPresets.slice(0, MAX_USER_PRESETS).forEach((item, index) => {
        if (!item || typeof item !== 'object') return;
        const presetInput = item as Partial<OverlayAdvancedPreset>;
        list.push({
          id: sanitizePresetId(presetInput.id, index, 'adv'),
          label: sanitizePresetLabel(presetInput.label, `CSS 预设 ${index + 1}`),
          css:
            typeof presetInput.css === 'string'
              ? presetInput.css.slice(0, MAX_ADVANCED_CSS_LENGTH)
              : '',
        });
      });
      return list;
    })(),
  };
}

/** 简单模式追加 CSS 的最大长度，防止异常配置把页面撑爆。 */
const MAX_CUSTOM_CSS_LENGTH = 8192;
/** 高级模式纯 CSS 的最大长度。 */
const MAX_ADVANCED_CSS_LENGTH = 16384;
