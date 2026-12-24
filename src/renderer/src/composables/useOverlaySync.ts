import { watch } from 'vue';
import type { OverlayState } from '@shared/ipc';
import { usePlayerStore } from '@/stores/player';
import { useThemeStore } from '@/stores/theme';

/**
 * 主窗口 → 主进程的 OBS 叠加层快照同步。
 *
 * 叠加页面拿到快照后按 `position + (Date.now() - sentAt)` 本地外推进度，
 * 所以只在切歌、播放/暂停、时长/封面变化、seek 或漂移超阈值时推；
 * 播放中每秒一次心跳校准。IPC 流量约等于每秒 1 条小消息。
 */
export function useOverlaySync(): void {
  const player = usePlayerStore();
  const theme = useThemeStore();

  let lastPosition = 0;
  let lastPushedAt = 0;

  function push(): void {
    const track = player.current;
    const cover = track?.album.cover;
    const snapshot: OverlayState = {
      hasTrack: Boolean(track),
      title: track?.title ?? '',
      artist: track?.artists.map((artist) => artist.name).join(' / ') ?? '',
      album: track?.album.name ?? '',
      cover: cover && /^https?:\/\//i.test(cover) ? cover : null,
      playing: player.playing,
      position: player.currentTime,
      duration: player.duration,
      sentAt: Date.now(),
      themeColor: theme.paletteInfo.accent,
    };
    window.sakura.overlay.pushState(snapshot);
    lastPosition = snapshot.position;
    lastPushedAt = snapshot.sentAt;
  }

  watch(
    () => player.current?.key ?? null,
    () => push(),
  );

  watch(
    () => player.current?.album.cover ?? null,
    () => {
      if (player.current) push();
    },
  );

  watch(
    () => player.playing,
    () => {
      if (player.current) push();
    },
  );

  watch(
    () => player.duration,
    () => {
      if (player.current) push();
    },
  );

  watch(
    () => player.currentTime,
    (time) => {
      if (!player.current) return;
      const drift = Math.abs(time - (lastPosition + (Date.now() - lastPushedAt) / 1000));
      const stale = player.playing && Date.now() - lastPushedAt > 1000;
      if (drift > 1.5 || stale) push();
    },
  );

  // 切换主题配色时，叠加层的进度条主色跟着变。
  watch(
    () => theme.paletteInfo.accent,
    () => push(),
  );

  // 启动时先推一帧空快照，叠加页面在播放前也能拿到主题色。
  push();
}
