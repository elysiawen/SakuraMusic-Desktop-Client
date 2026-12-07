<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import SakuraPetals from '@/components/common/SakuraPetals.vue';
import AppWallpaper from '@/components/common/AppWallpaper.vue';
import AppSidebar from '@/components/layout/AppSidebar.vue';
import { nowPlayingModeDef } from '@/components/nowPlaying/nowPlayingModes';
import { initNowPlayingHost } from '@/nowPlaying/host';
import PlayerBar from '@/components/layout/PlayerBar.vue';
import TitleBar from '@/components/layout/TitleBar.vue';
import { useTransport } from '@/composables/useTransport';
import { useDevicesStore } from '@/stores/devices';
import { useLibraryStore } from '@/stores/library';
import { useOfflineStore } from '@/stores/offline';
import { usePlayerStore } from '@/stores/player';
import { usePreferencesStore } from '@/stores/preferences';
import { useRoomStore } from '@/stores/room';
import { useThemeStore } from '@/stores/theme';
import { useUiStore } from '@/stores/ui';
import { useWallpaperStore } from '@/stores/wallpaper';

const theme = useThemeStore();
const wallpaper = useWallpaperStore();
const player = usePlayerStore();
const transport = useTransport();
const library = useLibraryStore();
const offline = useOfflineStore();
const devices = useDevicesStore();
const preferences = usePreferencesStore();
const room = useRoomStore();
const ui = useUiStore();
const route = useRoute();
const router = useRouter();

/**
 * 所有页面共用 .app-content 这一个滚动容器，RouterView 只是它的子节点。
 * 切路由时容器 DOM 不变，scrollTop 会被下一页原样继承：A 页滚到中段，
 * B 页打开就是中段；B 页滚到顶，返回 A 也跟着到顶。
 * 所以按 fullPath 各记一份：离开时存，回来时恢复，没去过的从顶部开始。
 */
const contentRef = ref<HTMLElement | null>(null);
const scrollPositions = new Map<string, number>();

function restoreScroll(path: string): void {
  const target = scrollPositions.get(path) ?? 0;
  const element = contentRef.value;
  if (!element) return;
  element.scrollTop = target;
  // 页面数据晚到时内容才撑开，第一次赋值可能被浏览器夹回去，补一次。
  if (target <= 0 || element.scrollTop >= target) return;
  window.setTimeout(() => {
    if (route.fullPath === path && contentRef.value) contentRef.value.scrollTop = target;
  }, 200);
}

watch(
  () => route.fullPath,
  (to, from) => {
    const element = contentRef.value;
    if (!element) return;
    /*
     * 带 hash 的跳转是在指定「要落到哪一段」（比如设置页的 #setting-appearance），
     * 目标页面自己会滚。这里再按记录位置恢复一次会把它顶回去——而且
     * `fullPath` 含 hash，同一个页面换锚点也会走到这里。
     */
    if (to.includes('#')) return;
    // 回调触发时 DOM 还是旧页面，scrollTop 正好是它的位置。
    if (from) scrollPositions.set(from, element.scrollTop);
    void nextTick(() => restoreScroll(to));
  },
);

/** 雾笺/绘光整页是夜色场景：播放页底色跟着用深色，浅色主题下切换时才不会透出白 */
const stageDark = computed(() => nowPlayingModeDef(ui.nowPlayingMode).stageTone === 'dark');

// 弹出式播放窗口的宿主桥：推快照、收命令、接管「打开全屏歌词」的入口
// （独立窗口开着时点封面是把它叫到最前，播放页全局只有一份）。
initNowPlayingHost();

/** 起播时写一条播放历史；记录失败不影响播放，store 内部已吞掉异常。 */
watch(
  () => (player.playing ? player.current : null),
  (track) => {
    if (track) void library.recordPlay(track);
  },
);

/** 输入框或按钮上按空格应该走各自的默认行为，不该被全局快捷键抢走。 */
function ownsSpace(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  const tag = element.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    tag === 'BUTTON' ||
    tag === 'A' ||
    element.isContentEditable
  );
}

function focusSearch(): void {
  window.dispatchEvent(new CustomEvent('sakura:focus-search'));
}

async function onKeydown(event: KeyboardEvent): Promise<void> {
  // 全屏歌词页自己接管键盘（Esc 收起、空格播放、左右跳转），这里不要再抢一遍。
  if (ui.lyricsOpen) return;

  if ((event.ctrlKey || event.metaKey) && (event.key === 'f' || event.key === 'k')) {
    event.preventDefault();
    if (route.name === 'search') {
      focusSearch();
      return;
    }
    // 搜索页是懒加载的，等它挂上 focus-search 的监听再派发。
    await router.push({ name: 'search' });
    window.setTimeout(focusSearch, 90);
    return;
  }

  if (event.repeat || ownsSpace(event.target)) return;

  switch (event.code) {
    case 'Space':
      event.preventDefault();
      transport.toggle();
      return;
    case 'ArrowLeft':
      event.preventDefault();
      transport.seek(Math.max(0, player.currentTime - 5));
      return;
    case 'ArrowRight':
      event.preventDefault();
      transport.seek(player.currentTime + 5);
      return;
    case 'ArrowUp':
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      player.setVolume(Math.min(1, player.volume + 0.05));
      return;
    case 'ArrowDown':
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      player.setVolume(Math.max(0, player.volume - 0.05));
      return;
    case 'KeyM':
      player.toggleMute();
      return;
    case 'KeyN':
      transport.next();
      return;
    case 'KeyP':
      transport.prev();
      return;
    case 'KeyL':
      ui.toggleLyrics();
      return;
    case 'KeyQ':
      ui.toggleQueue();
      return;
    default:
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
  // 自定义背景：拉一次本地配置，读到之后背景层才会显示。
  void window.sakura
    .getConfig()
    .then((config) => wallpaper.apply(config))
    .catch(() => {
      // 读不到配置就当没设过背景，用纯色底继续跑。
    });
  // 平台开关与静态能力：拉一次云端配置，失败时用本地快照顶着。
  void preferences.ensureInitialized();
  // 本地下载索引：播放器据此决定是走本地文件还是在线取流。
  void offline.load();
  // 下载进度 SSE：只在主壳活着时订阅，退出时断开。
  offline.connectProgress();
  // 一起听：先挂上房间事件的订阅与「重连后对账」，再连设备（房间事件走同一条 SSE）。
  room.init();
  // 设备长连接：在线即代表可被遥控，同时每秒上报本机播放状态。
  void devices.connect();
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
  offline.disconnectProgress();
  devices.disconnect();
});
</script>

<template>
  <div class="app-shell">
    <AppWallpaper />
    <SakuraPetals v-if="theme.petals" />

    <!--
      左右分层：侧边栏（含品牌行）占左边一整列，右边是「顶栏 + 内容」。
      顶部不再有横线把窗口切成上下两半，整窗只有侧边栏那道竖线。
    -->
    <div class="app-body">
      <AppSidebar />

      <div class="app-main">
        <TitleBar />
        <main ref="contentRef" class="app-content">
          <RouterView v-slot="{ Component }">
            <!--
              只缓存搜索页：用户从搜索跳到歌手主页、再点返回时，搜索词、结果、
              当前 tab 和分页都要原封不动。其它详情页（artist/album/collection）
              不在 include 里，照常卸载重建 —— 参数变了本来就要重新拉数据。
            -->
            <keep-alive include="SearchView">
              <component :is="Component" />
            </keep-alive>
          </RouterView>
        </main>
      </div>
    </div>

    <PlayerBar />

    <!--
      播放页底色：切换样式时新旧两层交叉淡化，中间必然有一段时间是半透明的；
      这层不参与切换、始终垫在下面，过渡期间透出的就是它而不是主界面。
    -->
    <Transition name="mode-backdrop">
      <div
        v-if="ui.lyricsOpen && player.current"
        class="mode-backdrop"
        :class="{ 'mode-backdrop--dark': stageDark }"
      />
    </Transition>

    <!--
      全屏歌词：盖住整个窗口（含品牌行与顶栏），页内自带一条同高的标题栏。
      展开/收起只在这层做动画（经典那套）；里面换样式是另一层交叉淡化。
    -->
    <Transition name="lyric">
      <div v-show="ui.lyricsOpen && player.current" class="mode-stage">
        <Transition name="mode-switch">
          <div :key="ui.nowPlayingMode" class="mode-switch-item">
            <component :is="nowPlayingModeDef(ui.nowPlayingMode).component" />
          </div>
        </Transition>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  height: 100vh;
  flex-direction: column;
  overflow: hidden;
}

/* 右侧常驻面板已取消：歌词走全屏覆盖层，队列走播放条弹出的浮层。 */
.app-body {
  display: grid;
  flex: 1;
  grid-template-columns: var(--sidebar-w) minmax(0, 1fr);
  min-height: 0;
}

/* 右侧列：顶栏与内容纵向排，顶栏不参与滚动。 */
.app-main {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
}

.app-content {
  position: relative;
  flex: 1;
  min-width: 0;
  overflow-x: hidden;
  overflow-y: auto;
  padding: 24px 32px 44px;
}

@media (max-width: 1120px) {
  .app-content {
    padding-right: 26px;
  }
}

/* 播放页的舞台：展开/收起由这一层的经典动画负责 */
.mode-stage {
  position: fixed;
  inset: 0;
  z-index: 30;
}

.lyric-enter-active,
.lyric-leave-active {
  transition:
    opacity 0.28s ease,
    transform 0.28s ease;
}

.lyric-enter-from,
.lyric-leave-to {
  opacity: 0;
  transform: translateY(22px) scale(0.99);
}

/* 样式之间切换：只做透明度交叉淡化，不带位移 */
.mode-switch-item {
  position: absolute;
  inset: 0;
}

.mode-switch-enter-active {
  transition: opacity 0.32s ease;
}

.mode-switch-leave-active {
  transition: opacity 0.22s ease;
}

.mode-switch-enter-from,
.mode-switch-leave-to {
  opacity: 0;
}

/* 播放页的常驻底色：切换样式时它不参与（始终不透明，挡住主界面）；
   但打开播放页时要跟着一起淡入，否则屏幕先「啪」地变黑，入场动画就没对比了 */
.mode-backdrop {
  position: fixed;
  inset: 0;
  z-index: 30;
  background: var(--bg);
}

/* 舞台是夜色场景（雾笺/绘光）时底色也跟着深，切换样式期间不会透出白 */
.mode-backdrop--dark {
  background: #05070a;
}

.mode-backdrop-enter-active,
.mode-backdrop-leave-active {
  transition: opacity 0.28s ease;
}

.mode-backdrop-enter-from,
.mode-backdrop-leave-to {
  opacity: 0;
}
</style>
