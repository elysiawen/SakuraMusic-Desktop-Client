<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import type { DesktopConfig, TrayCommand, TrayMenuState } from '@shared/ipc';
import AppIcon from '@/components/common/AppIcon.vue';

/**
 * 自绘托盘菜单（独立窗口）。
 *
 * 窗口与卡片等大（无阴影留白），不铺满显示器；点击窗口外由主进程的
 * blur 收起，Esc 也能收起。卡片尺寸挂载后测量并回报主进程定窗口大小。
 */

/** 卡片宽度（px），与主进程 CARD_WIDTH 一致。 */
const CARD_WIDTH = 284;

const state = ref<TrayMenuState | null>(null);
const prefs = ref<DesktopConfig | null>(null);
/** 拖动音量时不接受回推，避免滑块被 120ms 节流的快照拉回去。 */
const volumeDraft = ref<number | null>(null);
const cardRef = ref<HTMLElement | null>(null);

const playing = computed(() => state.value?.playing === true);
const hasTrack = computed(() => state.value?.hasTrack === true);
const liked = computed(() => state.value?.liked === true);
const muted = computed(() => state.value?.muted === true);
const title = computed(() => state.value?.title ?? 'Sakura Music');
const artist = computed(() => state.value?.artist ?? '');
const volume = computed(() => volumeDraft.value ?? state.value?.volume ?? 0);
const desktopLyric = computed(() => prefs.value?.desktopLyric === true);
const lyricLocked = computed(() => prefs.value?.lyricLocked === true);

/** 播放模式：图标与提示文案和播放条保持同一套映射。 */
const playMode = computed(() => state.value?.mode ?? 'order');
const modeIcon = computed(() => {
  if (playMode.value === 'one') return 'repeat-one';
  if (playMode.value === 'all') return 'repeat';
  if (playMode.value === 'shuffle') return 'shuffle';
  return 'list';
});
const modeLabel = computed(() => {
  if (playMode.value === 'one') return '单曲循环';
  if (playMode.value === 'all') return '列表循环';
  if (playMode.value === 'shuffle') return '随机播放';
  return '顺序播放';
});

const volumePercent = computed(() => Math.round(volume.value * 100));
/** range 轨道的已填充渐变，让滑块左侧呈现深色。 */
const volumeTrackStyle = computed(() => ({
  background: `linear-gradient(to right, #333 0%, #333 ${volumePercent.value}%, #e6e6e6 ${volumePercent.value}%, #e6e6e6 100%)`,
}));

const offs: Array<() => void> = [];

function send(command: TrayCommand): void {
  window.sakura.tray.sendCommand(command);
}

function onVolumeInput(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value) / 100;
  volumeDraft.value = value;
  send({ type: 'setVolume', value });
}

function onVolumeCommit(): void {
  volumeDraft.value = null;
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') send({ type: 'hide' });
}

/** 测量卡片实际高度，让主进程把窗口收缩到刚好包住卡片。 */
function reportSize(): void {
  const card = cardRef.value;
  if (!card) return;
  void window.sakura.tray.reportSize({
    width: CARD_WIDTH,
    height: card.offsetHeight,
  });
}

onMounted(async () => {
  try {
    state.value = await window.sakura.tray.getState();
  } catch {
    state.value = null;
  }
  try {
    prefs.value = await window.sakura.getConfig();
  } catch {
    prefs.value = null;
  }
  offs.push(
    window.sakura.tray.onState((value) => {
      state.value = value;
    }),
    window.sakura.lyric.onPrefs((value) => {
      prefs.value = value;
    }),
  );
  window.addEventListener('keydown', onKeydown);
  // 等首帧渲染完再测量，确保字体与图标已布局到位。
  await nextTick();
  reportSize();
});

onBeforeUnmount(() => {
  for (const off of offs) off();
  window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <div class="host">
    <div ref="cardRef" class="card">
      <div class="transport">
        <button type="button" class="round" title="上一首" @click="send({ type: 'prev' })">
          <AppIcon name="prev" :size="17" />
        </button>
        <button
          type="button"
          class="round primary"
          :title="playing ? '暂停' : '播放'"
          @click="send({ type: 'toggle' })"
        >
          <AppIcon :name="playing ? 'pause' : 'play'" :size="19" />
        </button>
        <button type="button" class="round" title="下一首" @click="send({ type: 'next' })">
          <AppIcon name="next" :size="17" />
        </button>
      </div>

      <div class="track">
        <button
          type="button"
          class="icon"
          :class="{ liked }"
          :disabled="!hasTrack"
          title="喜欢"
          @click="send({ type: 'toggleLike' })"
        >
          <AppIcon name="heart" :size="17" :filled="liked" />
        </button>
        <span class="title" :title="artist ? `${title} - ${artist}` : title">{{ title }}</span>
        <button
          type="button"
          class="icon"
          :class="{ accent: playMode !== 'order' }"
          :title="modeLabel"
          :aria-label="modeLabel"
          @click="send({ type: 'cycleMode' })"
        >
          <AppIcon :name="modeIcon" :size="16" />
        </button>
      </div>

      <div class="volume">
        <button
          type="button"
          class="icon"
          :title="muted ? '取消静音' : '静音'"
          @click="send({ type: 'toggleMute' })"
        >
          <AppIcon :name="muted || volume === 0 ? 'mute' : 'volume'" :size="16" />
        </button>
        <input
          type="range"
          min="0"
          max="100"
          step="1"
          :value="volumePercent"
          :style="volumeTrackStyle"
          aria-label="音量"
          @input="onVolumeInput"
          @change="onVolumeCommit"
        />
      </div>

      <div class="divider" />

      <button type="button" class="row" @click="send({ type: 'toggleDesktopLyric' })">
        <AppIcon name="music" :size="16" />
        <span class="label">显示桌面歌词</span>
        <span class="switch" :class="{ on: desktopLyric }"><i /></span>
      </button>
      <button
        type="button"
        class="row"
        :disabled="!desktopLyric"
        @click="send({ type: 'toggleLyricLocked' })"
      >
        <AppIcon name="lock" :size="16" />
        <span class="label">锁定桌面歌词</span>
        <span class="switch" :class="{ on: lyricLocked }"><i /></span>
      </button>

      <div class="divider" />

      <button type="button" class="row" @click="send({ type: 'openSettings' })">
        <AppIcon name="settings" :size="16" />
        <span class="label">设置</span>
      </button>

      <div class="divider" />

      <button type="button" class="row" @click="send({ type: 'switchAccount' })">
        <AppIcon name="logout" :size="16" />
        <span class="label">切换账号</span>
      </button>
      <button type="button" class="row danger" @click="send({ type: 'quit' })">
        <AppIcon name="power" :size="16" />
        <span class="label">退出 Sakura Music</span>
      </button>
    </div>
  </div>
</template>

<style>
/* 托盘菜单窗口整体透明：只保留卡片本身的圆角。 */
html,
body,
#app {
  margin: 0;
  background: transparent !important;
  overflow: hidden;
}
</style>

<style scoped>
.host {
  /* 窗口与卡片等大，不留阴影留白。 */
  box-sizing: border-box;
  width: 100%;
  height: 100%;
}

.card {
  box-sizing: border-box;
  width: 284px;
  padding: 12px 12px 10px;
  border: 1px solid rgba(0, 0, 0, 0.07);
  border-radius: 14px;
  background: #fff;
  color: #222;
  user-select: none;
  -webkit-user-select: none;
}

.transport {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 26px;
  padding: 2px 0 10px;
}

.round {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1.5px solid #d2d2d2;
  border-radius: 50%;
  background: #fff;
  color: #3a3a3a;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.round.primary {
  width: 38px;
  height: 38px;
  border-color: #333;
  color: #222;
}

.round:hover {
  background: #f3f3f3;
}

.round:active {
  background: #e8e8e8;
}

.track {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 32px;
}

.icon {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: none;
  color: #9a9a9a;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}

.icon:hover {
  background: #f3f3f3;
  color: #333;
}

.icon.liked {
  color: #f04a5a;
}

.icon.accent {
  color: var(--accent);
}

.icon:disabled {
  opacity: 0.35;
  cursor: default;
}

.title {
  flex: 1;
  overflow: hidden;
  color: #1f1f1f;
  font-size: 13px;
  text-align: center;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.volume {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 30px;
  padding: 0 2px;
}

.volume input[type='range'] {
  flex: 1;
  height: 4px;
  margin: 0;
  border-radius: 2px;
  outline: none;
  -webkit-appearance: none;
  appearance: none;
  cursor: pointer;
}

.volume input[type='range']::-webkit-slider-thumb {
  width: 13px;
  height: 13px;
  border: none;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
  -webkit-appearance: none;
  appearance: none;
}

.divider {
  height: 1px;
  margin: 8px -12px;
  background: #efefef;
}

.row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: 34px;
  padding: 0 6px;
  border: none;
  border-radius: 8px;
  background: none;
  color: #2b2b2b;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s ease;
}

.row:hover {
  background: #f5f5f5;
}

.row:active {
  background: #ececec;
}

.row:disabled {
  opacity: 0.4;
  cursor: default;
}

.row .label {
  flex: 1;
}

.row.danger {
  color: #e0484f;
}

.switch {
  position: relative;
  flex: none;
  width: 30px;
  height: 16px;
  border-radius: 8px;
  background: #d8d8d8;
  transition: background 0.15s ease;
}

.switch i {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
  transition: transform 0.15s ease;
}

.switch.on {
  background: var(--accent);
}

.switch.on i {
  transform: translateX(14px);
}
</style>
