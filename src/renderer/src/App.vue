<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import ToastHost from '@/components/common/ToastHost.vue';
import { useDesktopLyricSync } from '@/composables/useDesktopLyricSync';
import { useOverlaySync } from '@/composables/useOverlaySync';
import { useTaskbarPreview } from '@/composables/useTaskbarPreview';
import { useTrayMenuSync } from '@/composables/useTrayMenuSync';
import { useAuthStore } from '@/stores/auth';
import { usePlayerStore } from '@/stores/player';

const router = useRouter();
const auth = useAuthStore();
const player = usePlayerStore();

// 桌面歌词窗口的播放状态来源：只挂 watchers，随应用生命周期存在。
useDesktopLyricSync();
// Windows 任务栏缩略图预览：卡片素材与缩略图按钮命令，非 Windows 内部直接返回。
useTaskbarPreview();
// OBS 叠加层：推当前播放快照（主进程按开关决定是否对外提供页面）。
useOverlaySync();
// 自绘托盘菜单：推播放快照、执行菜单发来的动作。
useTrayMenuSync();

/**
 * 会话过期统一在 API 客户端里派发事件，这里只负责收尾：
 * 清掉用户态并跳登录，避免每个页面各写一遍。
 */
function onAuthExpired(): void {
  // 音频引擎不依赖登录态，会话被踢掉后不会自己停；先暂停再回登录页。
  player.pause();
  auth.markSignedOut();
  const current = router.currentRoute.value;
  if (current.name !== 'login') {
    void router.replace({ name: 'login', query: { redirect: current.fullPath } });
  }
}

// 离线模式不做自动重连：重连入口在主壳顶部的「离线模式」状态条，由用户点击触发。

onMounted(() => window.addEventListener('sakura:auth-expired', onAuthExpired));
onBeforeUnmount(() => window.removeEventListener('sakura:auth-expired', onAuthExpired));
</script>

<template>
  <RouterView />
  <ToastHost />
</template>
