import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';
import type { DesktopConfig } from '@shared/ipc';

/**
 * 自定义背景图。
 *
 * 这一层只做两件事：把配置里的**文件名**拼成协议 URL，以及维护
 * 「当前有没有背景」。图片本身由 `sakura://app/wallpaper/<file>` 提供，
 * 走主进程的协议 handler——渲染进程拿不到任意文件路径（`contextIsolation`），
 * 也不该拿。
 *
 * 为什么存文件名而不是绝对路径：目录由主进程决定（`userData/wallpapers`），
 * 换机器、换用户目录都不用迁移；渲染端也不必知道文件系统结构。
 */

/** 协议层约定的壁纸前缀。与 `main/protocol/index.ts` 的 WALLPAPER_PREFIX 一致。 */
const WALLPAPER_URL_PREFIX = 'sakura://app/wallpaper/';

export const useWallpaperStore = defineStore('wallpaper', () => {
  const file = ref<string | null>(null);
  const blur = ref(24);
  const opacity = ref(1);
  const dim = ref(0.35);
  /** 侧边栏模糊；null = 用主题默认值。 */
  const sidebarBlur = ref<number | null>(null);
  /** 侧边栏底色不透明度；null = 默认（没背景图实心，有背景图 0.62）。 */
  const sidebarOpacity = ref<number | null>(null);
  /** 播放条模糊；null = 用主题默认值。 */
  const playerBarBlur = ref<number | null>(null);
  /** 播放条底色不透明度。 */
  const playerBarOpacity = ref(0.84);

  /**
   * 背景图 URL；没有背景时是 null。
   *
   * 文件名是内容哈希（主进程算的），内容变了名字必然变，
   * 所以这里不需要加 `?v=` 之类的破缓存参数。
   */
  const url = computed(() => (file.value ? `${WALLPAPER_URL_PREFIX}${file.value}` : null));
  const enabled = computed(() => url.value !== null);

  /**
   * 遮罩层颜色。
   *
   * 用底色（而不是写死的黑）来压暗：浅色主题下用白底压，深色下用深底压，
   * 两种模式下前景文字都能保住对比度。这也是为什么 `--bg` 参与计算，
   * 而不是简单地 `rgba(0,0,0,x)`。
   */
  const scrim = computed(() => `color-mix(in srgb, var(--bg) ${dim.value * 100}%, transparent)`);

  /**
   * 把「有没有背景」写到 `<html data-wallpaper>`。
   *
   * 样式层（侧边栏、外壳底色）只认这个属性，不认 store——CSS 拿不到
   * Pinia 的状态。`themes.css` 里 `:root[data-wallpaper='on']` 会把外壳
   * 换成半透明版本。
   */
  watch(
    enabled,
    (on) => {
      const root = document.documentElement;
      if (on) root.dataset.wallpaper = 'on';
      else delete root.dataset.wallpaper;
    },
    { immediate: true },
  );

  /**
   * 把各个表面的样式参数写到 `<html>` 的行内变量。
   *
   * 统一在一个 watch 里写，而不是每项一个：这些值经常一起变（用户连着拖
   * 几个滑杆），分开写会触发多次样式重算。`null` 一律表示「不覆盖」，
   * 删掉变量让 CSS 里的回退链接管。
   *
   * 两级回退：侧边栏/播放条自己的值 → 主题默认（浅 22 / 深 28）。
   */
  watch(
    [sidebarBlur, sidebarOpacity, playerBarBlur, playerBarOpacity],
    ([sideBlur, sideAlpha, barBlur, barAlpha]) => {
      const root = document.documentElement;
      const set = (name: string, value: string | null): void => {
        if (value === null) root.style.removeProperty(name);
        else root.style.setProperty(name, value);
      };

      set('--sidebar-blur-override', sideBlur === null ? null : `${sideBlur}px`);
      set('--sidebar-alpha', sideAlpha === null ? null : String(sideAlpha));
      set('--player-bar-blur', barBlur === null ? null : `${barBlur}px`);
      // 0.84 是默认值，等于默认时不写，少一条无意义的覆盖。
      set('--player-bar-alpha', barAlpha === 0.84 ? null : String(barAlpha));

      /*
       * 侧边栏模糊打开时打个标记，让 CSS 知道该开 `backdrop-filter`。
       *
       * 光有 `--sidebar-blur-override` 不够：变量存在但值为 0 时也不该开
       * 滤镜（0 半径的滤镜纯属白占一个合成层）。`null` 表示没调过，
       * 此时主题默认值接管（恒大于 0），所以要开。
       */
      if (sideBlur === null || sideBlur > 0) {
        root.dataset.sidebarBlur = 'on';
      } else {
        delete root.dataset.sidebarBlur;
      }
    },
    { immediate: true },
  );

  /** 从主进程配置同步过来。设置页改动、其它窗口改动都走这里。 */
  function apply(config: DesktopConfig): void {
    file.value = config.wallpaperFile;
    blur.value = config.wallpaperBlur;
    opacity.value = config.wallpaperOpacity;
    dim.value = config.wallpaperDim;
    sidebarBlur.value = config.sidebarBlur;
    sidebarOpacity.value = config.sidebarOpacity;
    playerBarBlur.value = config.playerBarBlur;
    playerBarOpacity.value = config.playerBarOpacity;
  }

  /** 拖动滑杆时的即时预览：不写盘，松手后再提交。 */
  function preview(patch: {
    blur?: number;
    opacity?: number;
    dim?: number;
    sidebarBlur?: number;
    sidebarOpacity?: number;
    playerBarBlur?: number;
    playerBarOpacity?: number;
  }) {
    if (patch.blur !== undefined) blur.value = patch.blur;
    if (patch.opacity !== undefined) opacity.value = patch.opacity;
    if (patch.dim !== undefined) dim.value = patch.dim;
    if (patch.sidebarBlur !== undefined) sidebarBlur.value = patch.sidebarBlur;
    if (patch.sidebarOpacity !== undefined) sidebarOpacity.value = patch.sidebarOpacity;
    if (patch.playerBarBlur !== undefined) playerBarBlur.value = patch.playerBarBlur;
    if (patch.playerBarOpacity !== undefined) playerBarOpacity.value = patch.playerBarOpacity;
  }

  return {
    file,
    blur,
    opacity,
    dim,
    sidebarBlur,
    sidebarOpacity,
    playerBarBlur,
    playerBarOpacity,
    url,
    enabled,
    scrim,
    apply,
    preview,
  };
});
