<script setup lang="ts">
import { computed } from 'vue';
import { useWallpaperStore } from '@/stores/wallpaper';

/**
 * 全窗背景层。
 *
 * 放在 `AppShell` 最底下、`position: fixed; z-index: var(--z-bg)`——
 * 侧边栏、内容区、播放条都是不透明/半透明的表面，铺在它上面就自然形成
 * 「透出背景」的效果，不需要逐个组件改 `background`。
 *
 * 模糊用 `filter` 而不是 `backdrop-filter`：模糊的是图片自己，不是它后面
 * 的内容。`backdrop-filter` 在这里完全没效果（图片下面什么都没有），
 * 而且会强迫整条合成链重算。
 */
const wallpaper = useWallpaperStore();

/**
 * 放大一点点再模糊。
 *
 * 模糊滤镜会把边缘往外「吃」，直接铺满时四边会出现一圈半透明的暗边
 * （因为采样到了容器外的透明像素）。放大 6% 把这条边推出可视区域。
 */
const imageStyle = computed(() => ({
  backgroundImage: wallpaper.url ? `url("${wallpaper.url}")` : 'none',
  filter: wallpaper.blur > 0 ? `blur(${wallpaper.blur}px)` : 'none',
  opacity: String(wallpaper.opacity),
}));
</script>

<template>
  <div v-if="wallpaper.enabled" class="wallpaper" aria-hidden="true">
    <div class="wallpaper-image" :style="imageStyle" />
    <div class="wallpaper-scrim" :style="{ background: wallpaper.scrim }" />
  </div>
</template>

<style scoped>
.wallpaper {
  position: fixed;
  inset: 0;
  z-index: var(--z-bg);
  overflow: hidden;
  /* 纯装饰层：不该拦截任何点击。 */
  pointer-events: none;
}

.wallpaper-image {
  position: absolute;
  /* 放大 6% 并反向偏移，把模糊产生的暗边推出可视区。 */
  inset: -3%;
  background-position: center;
  background-size: cover;
  background-repeat: no-repeat;
  /*
   * 模糊一张 4K 图很吃 GPU，`will-change` 让浏览器提前把它提成独立图层，
   * 拖动窗口或滚动内容时不会每帧重算。
   */
  will-change: filter, opacity;
  transition:
    filter var(--dur) var(--ease),
    opacity var(--dur) var(--ease);
}

.wallpaper-scrim {
  position: absolute;
  inset: 0;
  transition: background var(--dur) var(--ease);
}

/* 系统要求减少动态效果时，别做滤镜过渡。 */
@media (prefers-reduced-motion: reduce) {
  .wallpaper-image,
  .wallpaper-scrim {
    transition: none;
  }
}
</style>
