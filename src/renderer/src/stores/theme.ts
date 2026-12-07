import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';

/**
 * 主题：明暗模式 × 五套预设配色 + 一套自定义。
 *
 * 与 web 端共用同一套品牌语义，但桌面端的**默认值是浅色（白底）**——
 * 之前默认「跟随系统」，系统是深色时一打开就是黑的，不符合这里的默认观感。
 *
 * 所有变量写到 `<html data-theme data-palette>`，样式层只认这两个属性。
 */

export type ThemeMode = 'system' | 'light' | 'dark';

/**
 * 五套预设配色 + 一套自定义。**顺序即面板里的展示顺序**，默认的放第一个。
 *
 * `deep` 是默认配色（见下面的 `palette` 初值），排首位是有意的：
 * 面板第一格就是「当前生效的那个」，用户不用先找。
 *
 * 自定义那套（`custom`）不在这里——它的颜色由用户自己选，
 * 存在 `customAccent` / `customAccent2` 里，见 `apply()`。
 */
export const PALETTES = [
  { id: 'deep', name: '深海', accent: '#5b8cff', accent2: '#8fb6ff' },
  { id: 'sakura', name: '樱花', accent: '#ff7aa2', accent2: '#ffb3c7' },
  { id: 'matcha', name: '抹茶', accent: '#6fc47a', accent2: '#b7e4a8' },
  { id: 'wisteria', name: '紫藤', accent: '#a78bfa', accent2: '#c4b5fd' },
  { id: 'sunset', name: '晚霞', accent: '#ff9a62', accent2: '#ffc48a' },
] as const;

/** 预设配色的 id。自定义不在其中——它是另一条分支。 */
export type PresetPaletteId = (typeof PALETTES)[number]['id'];
/** 面板里可选的全部配色 id：五套预设 + 自定义。 */
export type PaletteId = PresetPaletteId | 'custom';

/** 默认配色。别写成 `PALETTES[n]` 那种下标——调整顺序时会静默指错。 */
export const DEFAULT_PALETTE: PaletteId = 'deep';

/** 自定义配色的初始值（用户还没选过时用它）。 */
export const DEFAULT_CUSTOM_ACCENT = '#5b8cff';
export const DEFAULT_CUSTOM_ACCENT2 = '#8fb6ff';

interface StoredTheme {
  mode?: ThemeMode;
  palette?: PaletteId;
  petals?: boolean;
  /** 自定义配色的主色 / 次色。只有 `palette === 'custom'` 时用得上。 */
  customAccent?: string;
  customAccent2?: string;
}

export const STORAGE_KEY = 'sakura.desktop.theme';

function loadStored(): StoredTheme {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as StoredTheme;
  } catch {
    return {};
  }
}

function isMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark';
}

function isPalette(value: unknown): value is PaletteId {
  if (value === 'custom') return true;
  return PALETTES.some((item) => item.id === value);
}

function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

/**
 * 算一个能和给定底色拉开对比的文字色。
 *
 * `--accent-contrast` 是「铺在 accent 色块上的文字颜色」。预设那几套都是
 * 手挑的，自定义配色没法手挑，就按亮度算：亮底配深字、暗底配白字。
 * 用 sRGB 的相对亮度近似（不做 gamma 校正，选色够用）。
 */
function contrastOn(hex: string): string {
  const value = hex.replace('#', '');
  const r = parseInt(value.slice(0, 2), 16) / 255;
  const g = parseInt(value.slice(2, 4), 16) / 255;
  const b = parseInt(value.slice(4, 6), 16) / 255;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.6 ? '#10151f' : '#ffffff';
}

export const useThemeStore = defineStore('theme', () => {
  const stored = loadStored();
  /** 缺省浅色：新装用户打开就是白底，想要深色自己去选。 */
  const mode = ref<ThemeMode>(isMode(stored.mode) ? stored.mode : 'light');
  const palette = ref<PaletteId>(isPalette(stored.palette) ? stored.palette : DEFAULT_PALETTE);
  const petals = ref(stored.petals !== false);

  /**
   * 自定义配色的两个色值。
   *
   * 和预设分开存：预设的颜色写死在 CSS 里，而这两个是用户选的，
   * 只能走内联 style（优先级高于 `:root[data-palette='...']` 那条规则）。
   */
  const customAccent = ref(isHexColor(stored.customAccent) ? stored.customAccent : DEFAULT_CUSTOM_ACCENT);
  const customAccent2 = ref(
    isHexColor(stored.customAccent2) ? stored.customAccent2 : DEFAULT_CUSTOM_ACCENT2,
  );

  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const systemDark = ref(media.matches);

  const resolvedMode = computed<'light' | 'dark'>(() =>
    mode.value === 'system' ? (systemDark.value ? 'dark' : 'light') : mode.value,
  );

  /**
   * 当前配色信息，面板拿它画色块。
   *
   * 自定义那套返回用户选的两个色；其余按 id 查表。查不到时退回默认，
   * 不返回 `undefined`——调用方都要读 `.accent`，少一次判空。
   */
  const paletteInfo = computed(() => {
    if (palette.value === 'custom') {
      return { id: 'custom' as const, name: '自定义', accent: customAccent.value, accent2: customAccent2.value };
    }
    return PALETTES.find((item) => item.id === palette.value) ?? PALETTES[0];
  });

  let initialized = false;

  function apply(): void {
    const root = document.documentElement;
    root.dataset.theme = resolvedMode.value;
    root.dataset.palette = palette.value;
    // 原生控件（滚动条、输入框、下拉）按这个值决定深浅。
    root.style.colorScheme = resolvedMode.value;

    /*
     * 自定义配色的两个变量走内联 style。
     *
     * 内联样式优先级高于 `:root[data-palette='custom']`（那条规则并不存在，
     * 因为颜色是用户选的，写不进 CSS）。退出自定义时要显式删掉这两个变量，
     * 否则它会一直压着预设配色——预设那边是 CSS 规则，比不过内联。
     */
    if (palette.value === 'custom') {
      root.style.setProperty('--accent', customAccent.value);
      root.style.setProperty('--accent-2', customAccent2.value);
      root.style.setProperty('--accent-contrast', contrastOn(customAccent.value));
    } else {
      root.style.removeProperty('--accent');
      root.style.removeProperty('--accent-2');
      root.style.removeProperty('--accent-contrast');
    }
  }

  function persist(): void {
    const value: StoredTheme = {
      mode: mode.value,
      palette: palette.value,
      petals: petals.value,
      customAccent: customAccent.value,
      customAccent2: customAccent2.value,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  }

  function init(): void {
    if (initialized) return;
    initialized = true;

    media.addEventListener('change', (event) => {
      systemDark.value = event.matches;
    });

    watch(
      [palette, resolvedMode, customAccent, customAccent2],
      () => {
        apply();
        persist();
      },
      { immediate: true },
    );

    watch(petals, persist);
  }

  function setMode(next: ThemeMode): void {
    mode.value = next;
  }

  function setPalette(next: PaletteId): void {
    palette.value = next;
  }

  /** 改自定义配色的色值。传进来就顺手切到自定义那套——用户既然在调色，就是要用它。 */
  function setCustomAccent(accent: string, accent2?: string): void {
    if (isHexColor(accent)) customAccent.value = accent;
    if (accent2 !== undefined && isHexColor(accent2)) customAccent2.value = accent2;
    palette.value = 'custom';
  }

  function togglePetals(): void {
    petals.value = !petals.value;
  }

  /** 重新从 localStorage 读取并应用。供独立窗口（托盘菜单等）跨窗口同步主题色。 */
  function reload(): void {
    const stored = loadStored();
    if (isMode(stored.mode)) mode.value = stored.mode;
    if (isPalette(stored.palette)) palette.value = stored.palette;
    if (stored.petals !== undefined) petals.value = stored.petals;
    if (isHexColor(stored.customAccent)) customAccent.value = stored.customAccent;
    if (isHexColor(stored.customAccent2)) customAccent2.value = stored.customAccent2;
  }

  return {
    mode,
    palette,
    petals,
    customAccent,
    customAccent2,
    resolvedMode,
    paletteInfo,
    init,
    reload,
    setMode,
    setPalette,
    setCustomAccent,
    togglePetals,
  };
});
