import { createPinia } from 'pinia';
import { createApp } from 'vue';
import { APP_NAME } from '@shared/constants';
import App from './App.vue';
import LyricWindow from './lyric/LyricWindow.vue';
import NowPlayingWindow from './nowPlaying/NowPlayingWindow.vue';
import TrayMenu from './tray/TrayMenu.vue';
import { router } from './router';
import { STORAGE_KEY, useThemeStore } from './stores/theme';
import { finishBootWhenReady, hideBootSplash } from './utils/bootSplash';
import { useMiPlayCoordinator } from './stores/lan/miplayCoordinator';
import './styles/index.css';

// 页面 origin 固定为 sakura://app，localStorage 由浏览器原生持久化，
// 不需要启动注入，也不需要在主进程里做状态镜像。

// 三个窗口共用同一入口，标题按 ?window= 区分——任务栏与窗口列表里一眼能认出来。
const windowKind = new URLSearchParams(window.location.search).get('window');
document.title =
  windowKind === 'nowplaying'
    ? `${APP_NAME} - NowPlaying`
    : windowKind === 'lyric'
      ? `${APP_NAME} - Lyric`
      : windowKind === 'tray'
        ? `${APP_NAME} - 托盘菜单`
        : APP_NAME;

// 桌面歌词窗口用同一个入口：`?window=lyric` 时只挂歌词视图，不加载整个应用。
if (windowKind === 'lyric') {
  // 透明置顶的歌词窗口不需要启动加载层。
  hideBootSplash();
  createApp(LyricWindow).mount('#app');
} else if (windowKind === 'nowplaying') {
  // 弹出式播放窗口：只挂播放页样式，但壳层组件（RouterLink/样式菜单）用到
  // 路由与 store，所以 pinia / router 照常装上。
  hideBootSplash();
  const pinia = createPinia();
  useThemeStore(pinia).init();

  const app = createApp(NowPlayingWindow);
  app.use(pinia);
  app.use(router);
  app.mount('#app');
} else if (windowKind === 'tray') {
  // 托盘菜单：只挂菜单组件，但需要 theme store 让开关等颜色跟随全局主题色。
  hideBootSplash();
  const pinia = createPinia();
  const theme = useThemeStore(pinia);
  theme.init();
  // 跨窗口同步：主窗修改主题色会持久化到 localStorage，托盘窗口作为独立渲染
  // 进程通过 storage 事件感知并重读，保证菜单打开时颜色与主窗实时一致。
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY) theme.reload();
  });
  const app = createApp(TrayMenu);
  app.use(pinia);
  app.mount('#app');
} else {
  const pinia = createPinia();

  // 主题必须在挂载前写到 <html> 上，否则首帧会闪一下默认配色。
  useThemeStore(pinia).init();

  const app = createApp(App);
  app.use(pinia);
  app.use(router);
  app.mount('#app');

  // MiPlay 协调器：桥接 player store ↔ WebCodecs 编码管线 ↔ 主进程投送。
  // 只在主窗口启动（NowPlaying / Lyric / Tray 都不参与）。
  useMiPlayCoordinator(pinia).init();

  // 加载层留到首屏路由就绪（含 /api/auth/me 与首屏懒加载组件）再撤。
  finishBootWhenReady(router.isReady());
}
