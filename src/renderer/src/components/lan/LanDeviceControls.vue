<script setup lang="ts">
/**
 * 局域网设备卡片的公共视图。
 *
 * 两层复用叠在这里：
 *
 * - `LanDeviceCard` 管**外壳**（圆角、封面块、底光、均衡器动画），协议卡片只填插槽；
 * - 本组件管**内容**（投放按钮、进度条、音量条、卡住提示），协议卡片只给一份
 *   `LanCardAdapter` 说明「字段叫什么、单位是什么」。
 *
 * 所以 DLNA 和 Cast 的卡片现在各剩三十行：模板差异为零，逻辑差异全在 adapter 里。
 */

import { computed } from 'vue';
import AppIcon from '@/components/common/AppIcon.vue';
import LanDeviceCard from '@/components/lan/LanDeviceCard.vue';
import { useLanDeviceCard, type LanCardAdapter } from '@/stores/lan/deviceCard';

const props = defineProps<{
  /** 卡片副标题：型号 · 地址。 */
  meta: string;
  /** 设备名。 */
  name: string;
  /** 类型徽标与封面兜底用的图标名。 */
  icon: string;
  /** 卡住时给用户的解释（各协议能给的线索不同）。 */
  stallHint: string;
  /** 该协议的 adapter。 */
  adapter: LanCardAdapter;
}>();

const card = useLanDeviceCard(() => props.adapter);

/** 设备没在放东西时的副文案：投送中 / 引导语。 */
const emptyHint = computed(() =>
  card.casting.value ? '正在投送…' : '点右上角「投放」把当前播放的歌投过来',
);
</script>

<template>
  <LanDeviceCard
    :name="name"
    :meta="meta"
    :playing="card.playing.value"
    :stalled="card.stalled.value"
    :idle="!card.isActive.value"
    :cover="card.cover.value"
  >
    <template #badge>
      <AppIcon :name="icon" :size="15" />
    </template>

    <template #tags>
      <!--
        两种投送方式的标记。
        不能都写「投放中」：跟随的那台断开是声音收回本机，单次的那台断开
        只是让它停下——本机一直在放自己的歌，两者的后果完全不同。
      -->
      <span v-if="card.mode.value === 'follow'" class="tag accent">跟随播放</span>
      <span v-else-if="card.mode.value === 'single'" class="tag single">单次投送</span>
    </template>

    <template #transport>
      <button
        v-if="card.isActive.value"
        type="button"
        class="btn play-pill"
        :class="{ 'is-playing': card.playing.value }"
        :title="card.playing.value ? '暂停' : '播放'"
        @click="card.onToggle"
      >
        <AppIcon :name="card.playing.value ? 'pause' : 'play'" :size="11" filled />
        {{ card.statusText.value }}
      </button>
      <button
        v-else
        type="button"
        class="btn play-pill"
        :disabled="card.casting.value"
        title="把当前播放的歌投到这台设备"
        @click="card.castCurrent"
      >
        <AppIcon name="play" :size="11" filled />
        {{ card.casting.value ? '投送中' : '投放' }}
      </button>
    </template>

    <template #cover-fallback>
      <AppIcon :name="icon" :size="26" :stroke-width="1.35" />
    </template>

    <template #track>
      <template v-if="card.title.value">
        <strong class="truncate" :title="card.title.value">{{ card.title.value }}</strong>
        <span class="truncate artists">{{ card.artists.value || '未知歌手' }}</span>
        <span class="truncate album">{{ card.album.value }}</span>
      </template>
      <template v-else>
        <strong class="muted">还没有投放内容</strong>
        <span class="album">{{ emptyHint }}</span>
      </template>
    </template>

    <template #controls>
      <div v-if="card.showProgress.value" class="control progress">
        <span class="time">{{ card.formatClock(card.seekValue.value) }}</span>
        <input
          class="slider"
          type="range"
          min="0"
          :max="card.totalSeconds.value"
          step="1"
          :value="card.seekValue.value"
          :style="{ '--fill': `${card.seekPercent.value}%` }"
          title="拖动调整播放进度"
          @input="card.onSeekInput"
          @change="card.onSeekCommit"
        />
        <span class="time">{{ card.formatClock(card.totalSeconds.value) }}</span>
      </div>

      <div class="control volume">
        <button
          type="button"
          class="vol-icon"
          :title="card.muted.value ? '取消静音' : '静音'"
          @click="card.setMuted(!card.muted.value)"
        >
          <AppIcon :name="card.muted.value ? 'mute' : 'volume'" :size="14" />
        </button>
        <input
          class="slider"
          type="range"
          min="0"
          max="100"
          step="1"
          :value="card.volumeValue.value"
          :style="{ '--fill': `${card.volumeValue.value}%` }"
          title="调整音量"
          @pointerdown="card.onVolumePointerDown"
          @input="card.onVolumeInput"
          @change="card.onVolumeCommit"
        />
        <span class="vol-num">{{ card.volumeLabel.value }}</span>

        <button
          v-if="card.isActive.value"
          type="button"
          class="btn-icon mini"
          title="退出投放并停止设备播放"
          @click="card.release"
        >
          <AppIcon name="power" :size="15" />
        </button>
      </div>

      <div v-if="card.mode.value === 'single'" class="hint">
        <AppIcon name="cast" :size="12" />
        <span>只放投过来的这一首，播完自动退出；本机播放不受影响。</span>
      </div>

      <div v-if="card.stalled.value" class="hint warn">
        <AppIcon name="alert" :size="12" />
        <span>{{ stallHint }}</span>
      </div>

      <div v-else-if="card.lastRoute.value === 'proxy' && card.isActive.value" class="hint">
        <AppIcon name="server" :size="12" />
        <span>这首走的是服务器中转（会占带宽）。</span>
      </div>
    </template>
  </LanDeviceCard>
</template>

<style scoped>
/* 外壳在 LanDeviceCard 里；这里只放内容区自己的样式。 */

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

/*
 * 单次投送用第二主题色，和「跟随播放」分开。
 *
 * 两种标记必须看得出差别：一个是「本机的声音从这里出去」，一个是
 * 「那台在自己放一首，和本机无关」。同色同字的标签等于没区分。
 */
.tag.single {
  background: color-mix(in srgb, var(--accent-2) 18%, transparent);
  color: var(--accent-2);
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

/*
 * 与「我的设备」同一套滑杆：渐变填充 + 悬停才出现的小圆点。
 * 用 background-size 画填充，比线性渐变的色标更容易算。
 */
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

.slider:disabled {
  cursor: not-allowed;
  opacity: 0.45;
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
