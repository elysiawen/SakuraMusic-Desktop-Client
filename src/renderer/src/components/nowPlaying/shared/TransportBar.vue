<script setup lang="ts">
import { usePlayerStore } from '@/stores/player';
import { formatTime } from '@/utils/format';
import AppIcon from '@/components/common/AppIcon.vue';
import { useTrack } from './useTrack';
import { useTransport } from './useTransport';

/**
 * 全屏播放页的进度条 + 传输控制。
 *
 * 五个模式原来各抄一份同样的模板（约 55 行）和同样的样式，改一处逻辑要
 * 改五遍——音量按钮的颜色就漏过四个模式。这里收成一份。
 *
 * ## 两种外观
 *
 * - `pill`：胶囊渐变播放键（Classic / Immersive）
 * - `glass`：圆形玻璃播放键（Lumiere / Machi / Nebbia）
 *
 * ## 两种音量展开
 *
 * - `pop`：绝对定位浮层，从按钮右侧揭开（Classic）
 * - `inline`：按键行内 0fr→1fr 展开，整排按键自然左移（其余四个）
 *
 * 这两组是独立的：Immersive 是 pill + inline，Classic 是 pill + pop。
 *
 * ## 为什么是两个根节点
 *
 * 父容器都是纵向 flex、靠 `gap` 拉开间距（8~10px 不等）。包一层 div 会
 * 把进度条和按键行挤成一块，间距全丢。所以这里用 fragment，由父容器
 * 继续管间距。
 */
withDefaults(
  defineProps<{
    /** 播放键外观。 */
    variant?: 'pill' | 'glass';
    /** 音量条的展开方式。 */
    volumeMode?: 'pop' | 'inline';
    /** 进度条走细版（4px，悬停涨到 6px）。沉浸式那套用。 */
    thin?: boolean;
  }>(),
  { variant: 'pill', volumeMode: 'inline', thin: false },
);

const player = usePlayerStore();
const { shownPlaying, currentMode, modeIcon } = useTrack();
const {
  shownTime,
  duration,
  progressPercent,
  volumePercent,
  toggle,
  prev,
  next,
  cycleMode,
  onSeekInput,
  onSeekDone,
  onVolumeInput,
} = useTransport();
</script>

<template>
  <div class="progress-row" :class="[`is-${variant}`, { 'is-thin': thin }]">
    <span class="time">{{ formatTime(shownTime) }}</span>
    <input
      class="range"
      type="range"
      min="0"
      :max="duration || 0"
      step="0.1"
      :value="shownTime"
      :style="{ '--fill': `${progressPercent}%` }"
      :disabled="duration <= 0"
      aria-label="播放进度"
      @input="onSeekInput"
      @change="onSeekDone"
      @pointerup="onSeekDone"
    />
    <span class="time">{{ formatTime(duration) }}</span>
  </div>

  <div class="transport" :class="[`is-${variant}`, { 'is-thin': thin }]">
    <button
      type="button"
      class="btn-icon transport-side"
      :class="{ 'is-active': currentMode !== 'order' }"
      :title="currentMode"
      @click="cycleMode"
    >
      <AppIcon :name="modeIcon" :size="18" />
    </button>

    <button type="button" class="btn-icon transport-skip" title="上一首" @click="prev">
      <AppIcon name="prev" :size="21" filled />
    </button>

    <button
      type="button"
      class="play-btn"
      :title="shownPlaying ? '暂停（空格）' : '播放（空格）'"
      @click="toggle"
    >
      <AppIcon v-if="player.loading" name="refresh" :size="19" class="spin" />
      <AppIcon v-else-if="shownPlaying" name="pause" :size="19" filled />
      <AppIcon v-else name="play" :size="19" filled />
    </button>

    <button type="button" class="btn-icon transport-skip" title="下一首" @click="next">
      <AppIcon name="next" :size="21" filled />
    </button>

    <div class="volume" :class="`is-${volumeMode}`">
      <button
        type="button"
        class="btn-icon transport-side"
        :class="{ 'is-active': !player.muted && player.volume > 0 }"
        :title="player.muted ? '取消静音' : '静音'"
        @click="player.toggleMute()"
      >
        <AppIcon :name="player.muted || player.volume === 0 ? 'mute' : 'volume'" :size="19" />
      </button>

      <!-- 两种展开方式都靠这层承载内部排布，inline 还要它做 0fr→1fr 的宽度动画。 -->
      <div class="volume-pop">
        <div class="volume-pop-inner">
          <input
            class="range volume-range"
            type="range"
            min="0"
            max="100"
            step="1"
            :value="volumePercent"
            :style="{ '--fill': `${volumePercent}%` }"
            aria-label="音量"
            @input="onVolumeInput"
          />
          <span class="volume-value">{{ volumePercent }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* ------------------------------ 进度条 ------------------------------ */

.progress-row {
  display: flex;
  width: var(--transport-progress-w, 100%);
  align-items: center;
  gap: var(--transport-progress-gap, 12px);
}.time {
  min-width: 38px;
  color: var(--text-faint);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  text-align: center;
}

/* ------------------------------ 按键行 ------------------------------ */

.transport {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
}

.transport-side {
  color: var(--text-muted);
}

.transport-side:hover {
  color: var(--text);
}

.transport-side.is-active {
  color: var(--accent);
}

.transport-skip {
  width: 32px;
  height: 32px;
  color: var(--text);
}

.transport-skip:hover {
  color: var(--accent);
}

/*
 * 胶囊外观：宽扁按钮 + 品牌渐变，按下时轻微缩放。
 * 尺寸和间距都比玻璃外观大一圈，字号也跟着回到 11.5px。
 */
.progress-row.is-pill .time {
  min-width: 46px;
  font-size: 11.5px;
}

.transport.is-pill {
  gap: 12px;
}

.transport.is-pill .transport-skip {
  width: 38px;
  height: 38px;
}

.play-btn {
  display: grid;
  width: 44px;
  height: 44px;
  place-items: center;
  border: 1px solid rgba(255, 255, 255, 0.28);
  border-radius: 50%;
  color: rgba(255, 255, 255, 0.94);
  background: radial-gradient(
    circle at 32% 26%,
    rgba(255, 255, 255, 0.32),
    rgba(255, 255, 255, 0.1) 58%,
    rgba(255, 255, 255, 0.05)
  );
  box-shadow:
    0 10px 24px -10px rgba(0, 0, 0, 0.55),
    inset 0 1px 0 rgba(255, 255, 255, 0.25);
  transition:
    transform 0.18s ease,
    background 0.18s ease;
}

.play-btn:hover {
  transform: scale(1.06);
  background: radial-gradient(
    circle at 32% 26%,
    rgba(255, 255, 255, 0.42),
    rgba(255, 255, 255, 0.16) 58%,
    rgba(255, 255, 255, 0.08)
  );
}

.play-btn:active {
  transform: scale(0.96);
}

/* 胶囊外观的播放键：实心渐变，暗底上也压得住。 */
.transport.is-pill .play-btn {
  width: 54px;
  height: 40px;
  border: 0;
  border-radius: 999px;
  color: var(--accent-contrast);
  background: linear-gradient(150deg, var(--accent), var(--accent-2));
  box-shadow: 0 12px 26px -14px color-mix(in srgb, var(--accent) 90%, transparent);
  transition:
    transform 0.18s ease,
    filter 0.18s ease;
}

.transport.is-pill .play-btn:hover {
  transform: scale(1.045);
  filter: saturate(1.08);
  background: linear-gradient(150deg, var(--accent), var(--accent-2));
}

.transport.is-pill .play-btn:active {
  transform: scale(0.97);
}

/* ------------------------------ 滑杆 ------------------------------ */

/*
 * 玻璃外观：暗场上的一道光痕。轨道半透白，填充是竖向渐变（上沿反光），
 * thumb 常显。
 */
.range {
  flex: 1;
  height: 10px;
  appearance: none;
  border-radius: 999px;
  background-color: rgba(255, 255, 255, 0.13);
  background-image: linear-gradient(
    180deg,
    rgba(246, 249, 253, 0.95),
    rgba(230, 237, 246, 0.5)
  );
  background-repeat: no-repeat;
  background-size: var(--fill) 100%;
  cursor: pointer;
  outline: none;
  transition: height 0.18s ease;
}

.range:disabled {
  cursor: default;
  opacity: 0.5;
}

.range::-webkit-slider-thumb {
  width: 14px;
  height: 14px;
  appearance: none;
  border-radius: 50%;
  background: radial-gradient(
    circle at 34% 28%,
    #ffffff 0%,
    rgba(238, 243, 250, 0.92) 45%,
    rgba(208, 219, 234, 0.78) 100%
  );
  box-shadow:
    0 1px 6px rgba(0, 0, 0, 0.35),
    0 0 10px rgba(255, 255, 255, 0.35);
  transition: transform 0.15s ease;
}

.range:active::-webkit-slider-thumb {
  transform: scale(1.2);
}

/* 胶囊外观的滑杆：品牌渐变填充，thumb 只在悬停时出现。 */
.progress-row.is-pill .range,
.transport.is-pill .volume-range {
  height: 6px;
  background-color: transparent;
  background-image:
    linear-gradient(90deg, var(--accent), var(--accent-2)),
    linear-gradient(var(--border-strong), var(--border-strong));
  background-size:
    var(--fill) 100%,
    100% 100%;
}

.progress-row.is-pill .range::-webkit-slider-thumb,
.transport.is-pill .volume-range::-webkit-slider-thumb {
  width: 12px;
  height: 12px;
  background: #fff;
  box-shadow:
    0 2px 8px rgba(0, 0, 0, 0.28),
    0 0 0 3px color-mix(in srgb, var(--accent) 32%, transparent);
  opacity: 0;
  transform: scale(0.6);
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}

.progress-row.is-pill .range:hover::-webkit-slider-thumb,
.progress-row.is-pill .range:active::-webkit-slider-thumb,
.transport.is-pill .volume-range:hover::-webkit-slider-thumb,
.transport.is-pill .volume-range:active::-webkit-slider-thumb {
  opacity: 1;
  transform: none;
}

.progress-row.is-pill {
  --transport-progress-w: min(720px, 100%);
}

/*
 * 沉浸式那套：进度条更细（4px），悬停才涨到 6px，时间与滑杆之间也紧一点。
 * 其余 pill 模式（Classic）是固定 6px。
 */
.progress-row.is-pill.is-thin {
  --transport-progress-gap: 10px;
}

.progress-row.is-pill.is-thin .range {
  height: 4px;
}

.progress-row.is-pill.is-thin:hover .range {
  height: 6px;
}

/* 音量条跟着走同一档粗细（它继承 .range 的高度，只覆盖 pill 的 6px）。 */
.transport.is-pill.is-thin .volume-range {
  height: 4px;
}

/* ------------------------------ 音量 ------------------------------ */

.volume {
  position: relative;
  display: flex;
  align-items: center;
}

.volume-range {
  width: 104px;
  flex: none;
}

.volume-value {
  min-width: 20px;
  color: var(--text-faint);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

/* 浮层：从按钮右侧原地揭开，不占按键行宽度。 */
.volume.is-pop::after {
  position: absolute;
  top: -8px;
  bottom: -8px;
  left: 100%;
  width: 10px;
  content: '';
}

.volume.is-pop .volume-pop {
  position: absolute;
  top: 50%;
  left: calc(100% + 6px);
  display: flex;
  align-items: center;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-strong);
  backdrop-filter: blur(var(--glass-blur));
  -webkit-backdrop-filter: blur(var(--glass-blur));
  box-shadow: var(--shadow-lg);
  opacity: 0;
  clip-path: inset(0 100% 0 0);
  transform: translateY(-50%);
  pointer-events: none;
  /* 收起留 120ms 宽限，展开不等。 */
  transition:
    clip-path 0.25s var(--ease) 0.12s,
    opacity 0.2s ease 0.12s;
}

/* 浮层到按钮之间的透明桥接。 */
.volume.is-pop .volume-pop::after {
  position: absolute;
  top: 0;
  bottom: 0;
  left: -8px;
  width: 8px;
  content: '';
}

.volume.is-pop:hover .volume-pop,
.volume.is-pop .volume-pop:hover {
  opacity: 1;
  clip-path: inset(0 0 0 0);
  pointer-events: auto;
  transition-delay: 0s;
}

/* 内层排布：滑杆 + 数值，两种展开方式共用。 */
.volume-pop-inner {
  display: flex;
  align-items: center;
  gap: 10px;
}

/* 内联：音量条在按键行内向右展开，整排按键自然左移。 */
.volume.is-inline .volume-pop {
  display: grid;
  grid-template-columns: 0fr;
  opacity: 0;
  transition:
    grid-template-columns 0.25s var(--ease),
    opacity 0.2s ease;
}

.volume.is-inline .volume-pop-inner {
  min-width: 0;
  overflow: hidden;
}

/* focus-within 是键盘通道：Tab 到音量按钮上也得把滑杆展开。 */
.volume.is-inline:hover .volume-pop,
.volume.is-inline:focus-within .volume-pop,
.volume.is-inline .volume-pop:hover {
  grid-template-columns: 1fr;
  opacity: 1;
}
</style>
