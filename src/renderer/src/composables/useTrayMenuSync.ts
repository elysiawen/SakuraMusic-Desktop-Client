import { watchEffect } from 'vue';
import { useRouter } from 'vue-router';
import type { TrayMenuState } from '@shared/ipc';
import { useTransport } from '@/composables/useTransport';
import { useAuthStore } from '@/stores/auth';
import { useLibraryStore } from '@/stores/library';
import { usePlayerStore } from '@/stores/player';
import { useRoomStore } from '@/stores/room';

/**
 * 自绘托盘菜单的宿主（主窗口侧）。
 *
 * 托盘菜单是独立窗口，拿不到这里的 Pinia：把播放状态拼成快照推过去，
 * 菜单发回的动作在这里落地执行。
 */

let started = false;

export function useTrayMenuSync(): void {
  if (started) return;
  started = true;

  const auth = useAuthStore();
  const player = usePlayerStore();
  const library = useLibraryStore();
  const room = useRoomStore();
  const transport = useTransport();
  const router = useRouter();

  // 喜欢状态没加载过的话，菜单里的红心会一直显示未收藏。
  if (auth.isAuthenticated && library.favorites.length === 0) {
    void library.loadFavorites().catch(() => undefined);
  }

  function snapshot(): TrayMenuState {
    const track = player.current;
    return {
      title: track?.title ?? 'Sakura Music',
      artist: track?.artists.map((item) => item.name).join(' / ') ?? '',
      hasTrack: Boolean(track),
      playing: player.playing,
      liked: track ? library.isFavorite(track) : false,
      // 与播放条保持一致：一起听占席位时显示房间的播放模式。
      mode: room.seatActive ? (room.playback?.mode ?? 'order') : player.mode,
      volume: player.volume,
      muted: player.muted,
    };
  }

  let timer: number | undefined;
  let pending: TrayMenuState | null = null;

  /**
   * 快照必须同步读取，watchEffect 才能收集到依赖（放进定时器里读会失去追踪）。
   * 发送本身做 120ms 轻节流：切歌/拖音量时不会连发。
   */
  watchEffect(() => {
    pending = snapshot();
    if (timer !== undefined) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      if (pending) window.sakura.tray.pushState(pending);
    }, 120);
  });

  window.sakura.tray.onCommand((command) => {
    switch (command.type) {
      case 'prev':
        transport.prev();
        break;
      case 'next':
        transport.next();
        break;
      case 'toggle':
        transport.toggle();
        break;
      case 'setVolume':
        player.setVolume(command.value);
        break;
      case 'toggleMute':
        player.toggleMute();
        break;
      case 'cycleMode':
        // 和播放页保持一致：一起听占着席位时改房间模式，否则改本地。
        if (room.seatActive) room.cycleMode();
        else player.cycleMode();
        break;
      case 'toggleLike': {
        const track = player.current;
        if (track) void library.toggleFavorite(track);
        break;
      }
      case 'openSettings':
        void router.push({ name: 'settings' });
        break;
      case 'switchAccount':
        // 主进程已经把窗口叫回来了，这里退出登录并回登录页。
        void auth.logout().finally(() => {
          void router.replace({ name: 'login' });
        });
        break;
      default:
        break;
    }
  });
}
