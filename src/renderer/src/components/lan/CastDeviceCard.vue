<script setup lang="ts">
import { computed, ref } from 'vue';
import AppIcon from '@/components/common/AppIcon.vue';
import LanDeviceCard from '@/components/lan/LanDeviceCard.vue';
import type { CastRenderer } from '@shared/ipc';
import { useCastStore } from '@/stores/lan/cast';

/**
 * 一台局域网 Google Cast 设备。
 *
 * 外壳与 DLNA 卡片共用（`LanDeviceCard`），差异只在能力上：
 * Cast 的状态是设备推过来的，所以进度和音量都能实时反映；
 * 音量的单位是 0..1，界面统一换成 0..100。
 */

const props = defineProps<{ renderer: CastRenderer }>();

const cast = useCastStore();

const isActive = computed(() => cast.activeId === props.renderer.id);
const state = computed(() => cast.statuses[props.renderer.id] ?? null);

const playing = computed(() => isActive.value && state.value?.state === 'PLAYING');

const showProgress = computed(
  () => isActive.value && state.value?.hasMedia === true && state.value.durationSeconds > 0,
);

/**
 * 拖动中的草稿值。
 *
 * 状态每 2 秒刷新一次，不做草稿的话按住滑块会被拉回去。
 */
const seekDraft = ref<number | null>(null);
const volumeDraft = ref<number | null>(null);

const seekValue = computed(() =>
  seekDraft.value !== null ? seekDraft.value : (state.value?.positionSeconds ?? 0),
);

/** 内部是 0..1，界面上用 0..100。 */
const volumeValue = computed(() => {
  if (volumeDraft.value !== null) return volumeDraft.value;
  return Math.round((state.value?.volume ?? 0) * 100);
});

function percentOf(value: number, total: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.min(100, Math.max(0, (value / total) * 100));
}

const seekPercent = computed(() =>
  percentOf(seekValue.value, state.value?.durationSeconds ?? 0),
);

/** 投放了但设备停在 IDLE：多半是格式不支持。 */
const stalled = computed(
  () => isActive.value && state.value?.state === 'STOPPED' && cast.castingTrack !== null,
);

const title = computed(() => {
  if (isActive.value && cast.castingTrack) return cast.castingTrack.title;
  return state.value?.title || '';
});

const artists = computed(() => {
  if (isActive.value && cast.castingTrack) return cast.castingTrack.artists;
  return state.value?.artist || '';
});

const album = computed(() => (isActive.value ? state.value?.album || '' : ''));

const cover = computed(() => {
  if (isActive.value && cast.castingTrack?.cover) return cast.castingTrack.cover;
  return state.value?.coverUrl ?? null;
});

const statusText = computed(() => {
  if (stalled.value) return '未播放';
  if (!state.value) return '空闲';
  switch (state.value.state) {
    case 'PLAYING':
      return '播放中';
    case 'PAUSED_PLAYBACK':
      return '已暂停';
    case 'STOPPED':
      return '已停止';
    default:
      return '空闲';
  }
});

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function onSeekInput(event: Event): void {
  seekDraft.value = Number((event.target as HTMLInputElement).value);
}

function onSeekCommit(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value);
  seekDraft.value = null;
  if (!Number.isFinite(value)) return;
  void cast.seek(value);
}

function onVolumeInput(event: Event): void {
  volumeDraft.value = Number((event.target as HTMLInputElement).value);
}

function onVolumeCommit(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value);
  volumeDraft.value = null;
  if (!Number.isFinite(value)) return;
  // 界面 0..100，协议要 0..1。
  void cast.setVolume(props.renderer.id, value / 100);
}
</script>

<template>
  <LanDeviceCard
    :name="renderer.name"
    :meta="`${renderer.model} · ${renderer.host}`"
    :playing="playing"
    :stalled="stalled"
    :idle="!isActive"
    :cover="cover"
  >
    <template #badge>
      <AppIcon name="cast" :size="15" />
    </template>

    <template #tags>
      <span v-if="isActive" class="tag accent">投放中</span>
    </template>

    <template #transport>
      <button
        v-if="isActive"
        type="button"
        class="btn play-pill"
        :class="{ 'is-playing': playing }"
        :title="playing ? '暂停' : '播放'"
        @click="cast.toggle()"
      >
        <AppIcon :name="playing ? 'pause' : 'play'" :size="11" filled />
        {{ statusText }}
      </button>
      <button
        v-else
        type="button"
        class="btn play-pill"
        :disabled="cast.casting"
        title="把当前播放的歌投到这台设备"
        @click="cast.castCurrent(renderer.id)"
      >
        <AppIcon name="play" :size="11" filled />
        {{ cast.casting ? '投送中' : '投放' }}
      </button>
    </template>

    <template #cover-fallback>
      <AppIcon name="cast" :size="26" :stroke-width="1.35" />
    </template>

    <template #track>
      <template v-if="title">
        <strong class="truncate" :title="title">{{ title }}</strong>
        <span class="truncate artists">{{ artists || '未知歌手' }}</span>
        <span class="truncate album">{{ album }}</span>
      </template>
      <template v-else>
        <strong class="muted">还没有投放内容</strong>
        <span class="album">
          {{ cast.casting ? '正在投送…' : '点右上角「投放」把当前播放的歌投过来' }}
        </span>
      </template>
    </template>

    <template #controls>
      <div v-if="showProgress" class="control progress">
        <span class="time">{{ formatClock(seekValue) }}</span>
        <input
          class="slider"
          type="range"
          min="0"
          :max="state?.durationSeconds ?? 0"
          step="1"
          :value="seekValue"
          :style="{ '--fill': `${seekPercent}%` }"
          title="拖动调整播放进度"
          @input="onSeekInput"
          @change="onSeekCommit"
        />
        <span class="time">{{ formatClock(state?.durationSeconds ?? 0) }}</span>
      </div>

      <div class="control volume">
        <button
          type="button"
          class="vol-icon"
          :title="state?.muted ? '取消静音' : '静音'"
          @click="cast.setMuted(renderer.id, !state?.muted)"
        >
          <AppIcon :name="state?.muted ? 'mute' : 'volume'" :size="14" />
        </button>
        <input
          class="slider"
          type="range"
          min="0"
          max="100"
          step="1"
          :value="volumeValue"
          :style="{ '--fill': `${volumeValue}%` }"
          title="调整音量"
          @input="onVolumeInput"
          @change="onVolumeCommit"
        />
        <span class="vol-num">{{ volumeValue }}</span>

        <button
          v-if="isActive"
          type="button"
          class="btn-icon mini"
          title="退出投放并停止设备播放"
          @click="cast.release()"
        >
          <AppIcon name="power" :size="15" />
        </button>
      </div>

      <div v-if="stalled" class="hint warn">
        <AppIcon name="alert" :size="12" />
        <span>
          设备收到了地址但没有开始播放。Cast 对部分无损格式解码支持有限，
          换一首标准音质的歌试试。
        </span>
      </div>

      <div v-else-if="cast.lastRoute === 'proxy' && isActive" class="hint">
        <AppIcon name="server" :size="12" />
        <span>这首走的是服务器中转（会占带宽）。</span>
      </div>
    </template>
  </LanDeviceCard>
</template>

<style scoped>
/* 卡片外壳在 LanDeviceCard 里；这里只放内容区自己的样式。 */

.tag {
  flex: none;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--surface-hover);
  color: var(--text-muted);
  font-size: 10px;
}

.tag.accent {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  color: var(--accent);
}

.play-pill {
  display: inline-flex;
  height: 26px;
  align-items: center;
  gap: 5px;
  padding: 0 10px;
  border-radius: var(--radius-pill);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 650;
}

.play-pill.is-playing {
  border-color: color-mix(in srgb, var(--accent) 34%, transparent);
  background: var(--accent-soft);
  color: var(--accent);
}

.play-pill:disabled {
  opacity: 0.45;
}

.now-copy strong {
  font-size: 13.5px;
  font-weight: 700;
  letter-spacing: -0.01em;
}

.now-copy .artists {
  color: var(--text-muted);
  font-size: 11.5px;
}

.now-copy .album {
  color: var(--text-faint);
  font-size: 10.5px;
}

.muted {
  color: var(--text-muted);
}

.control {
  display: flex;
  align-items: center;
  gap: 8px;
}

.time {
  min-width: 34px;
  flex: none;
  color: var(--text-faint);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

.control.progress .time:last-child {
  text-align: right;
}

.vol-icon {
  display: grid;
  width: 16px;
  flex: none;
  padding: 0;
  border: none;
  background: none;
  place-items: center;
  color: var(--text-faint);
  cursor: pointer;
}

.vol-icon:hover {
  color: var(--text);
}

.slider {
  --fill: 0%;
  height: 6px;
  flex: 1;
  min-width: 0;
  appearance: none;
  -webkit-appearance: none;
  border-radius: 999px;
  background-image:
    linear-gradient(90deg, var(--accent), var(--accent-2)),
    linear-gradient(var(--border-strong), var(--border-strong));
  background-repeat: no-repeat;
  background-size:
    var(--fill) 100%,
    100% 100%;
  cursor: pointer;
  outline: none;
}

.slider::-webkit-slider-thumb {
  width: 11px;
  height: 11px;
  appearance: none;
  -webkit-appearance: none;
  border-radius: 50%;
  background: #fff;
  box-shadow:
    0 2px 6px rgba(0, 0, 0, 0.3),
    0 0 0 3px color-mix(in srgb, var(--accent) 28%, transparent);
  opacity: 0;
  transform: scale(0.6);
  transition:
    opacity var(--dur-fast) var(--ease),
    transform var(--dur-fast) var(--ease);
}

.slider:hover::-webkit-slider-thumb,
.slider:active::-webkit-slider-thumb,
.slider:focus-visible::-webkit-slider-thumb {
  opacity: 1;
  transform: none;
}

.vol-num {
  min-width: 22px;
  flex: none;
  color: var(--text-faint);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.mini {
  width: 27px;
  height: 27px;
  flex: none;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text-muted);
}

.hint {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 7px 9px;
  border-radius: 9px;
  background: var(--surface-hover);
  color: var(--text-faint);
  font-size: 11px;
  line-height: 1.45;
}

.hint.warn {
  background: color-mix(in srgb, var(--warning) 12%, transparent);
  color: color-mix(in srgb, var(--warning) 88%, var(--text));
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
