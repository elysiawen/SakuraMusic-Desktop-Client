import { computed, onBeforeUnmount, ref } from 'vue';
import { usePlayerStore } from '@/stores/player';
import { useRoomStore } from '@/stores/room';

/**
 * 逐帧进度时钟（模块级单例）。
 *
 * `useTransport` 被每个播放页样式和 `TransportBar` 各调一次，如果每个实例
 * 都开一个 rAF，同一个窗口里会有六七个循环在跑。这里共用一份：
 * 谁先要谁启动，引用计数归零时停掉。
 *
 * 为什么需要它：`preciseTime()` 是方法，内部读 `performance.now()`，
 * 没有响应式依赖，`computed` 不会自己重算。投放时 `currentTime` 是 1.5 秒
 * 一跳的设备采样、弹窗里是 250ms 一拍的快照，直接拿它画进度条就是一顿一顿。
 */
const liveTime = ref(0);
let liveRaf = 0;
let liveUsers = 0;

/**
 * 时钟本身是模块级的，但 store 要等第一次 `useTransport` 调用之后再取：
 * 模块顶层执行时 Pinia 还没装好，取不到。
 */
let livePlayer: ReturnType<typeof usePlayerStore> | null = null;

function liveTick(): void {
  if (livePlayer) liveTime.value = livePlayer.preciseTime();
  liveRaf = requestAnimationFrame(liveTick);
}

function acquireLiveTime(player: ReturnType<typeof usePlayerStore>): void {
  livePlayer = player;
  liveUsers += 1;
  if (liveRaf === 0) liveRaf = requestAnimationFrame(liveTick);
}

function releaseLiveTime(): void {
  liveUsers -= 1;
  if (liveUsers <= 0) {
    liveUsers = 0;
    cancelAnimationFrame(liveRaf);
    liveRaf = 0;
  }
}

/**
 * 全屏播放页四个样式共用的传输控制。
 *
 * 一起听时坐在座位上，播放、切歌、模式、定位都改走 room store；否则用本地播放器。
 * 拖动进度先记在 seekDraft 里（拖动中显示的位置不跟播放器跳），松手才真正 seek。
 */
export function useTransport() {
  const player = usePlayerStore();
  const room = useRoomStore();

  const roomSeat = computed(() => room.seatActive);
  const seekDraft = ref<number | null>(null);

  acquireLiveTime(player);
  onBeforeUnmount(releaseLiveTime);

  const shownTime = computed(() => seekDraft.value ?? liveTime.value);
  const duration = computed(() => player.duration || 0);
  const progressPercent = computed(() =>
    duration.value > 0 ? Math.min(100, (shownTime.value / duration.value) * 100) : 0,
  );
  const volumePercent = computed(() => (player.muted ? 0 : Math.round(player.volume * 100)));

  function toggle(): void {
    if (roomSeat.value) room.toggle();
    else player.toggle();
  }

  function prev(): void {
    if (roomSeat.value) room.prev();
    else void player.prev();
  }

  function next(): void {
    if (roomSeat.value) room.next();
    else void player.next();
  }

  function cycleMode(): void {
    if (roomSeat.value) room.cycleMode();
    else player.cycleMode();
  }

  function seekTo(seconds: number): void {
    const value = Math.max(0, seconds);
    seekDraft.value = null;
    if (roomSeat.value) room.seek(value);
    else player.seek(value);
  }

  function onSeekInput(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(value)) seekDraft.value = value;
  }

  function onSeekDone(): void {
    if (seekDraft.value !== null) seekTo(seekDraft.value);
  }

  function onVolumeInput(event: Event): void {
    player.setVolume(Number((event.target as HTMLInputElement).value) / 100);
  }

  return {
    seekDraft,
    shownTime,
    duration,
    progressPercent,
    volumePercent,
    toggle,
    prev,
    next,
    cycleMode,
    seekTo,
    onSeekInput,
    onSeekDone,
    onVolumeInput,
  };
}
