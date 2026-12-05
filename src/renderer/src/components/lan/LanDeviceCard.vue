<script setup lang="ts">
/**
 * 局域网设备卡片的公共外壳。
 *
 * Cast 和 DLNA 的卡片长得一模一样（同样的圆角、封面块、滑杆、底光），
 * 只有「控制怎么发出去」不同。所以把视觉整块抽到这里，
 * 两种协议各自只填内容，不再各自复制一份 18KB 的样式。
 *
 * 用插槽而不是 props 传一堆配置：两种协议的状态字段虽然对齐了，
 * 但按钮文案、提示语、可用控件仍有差异，插槽最直接。
 */

defineProps<{
  /** 设备名。 */
  name: string;
  /** 副标题：型号 · 地址。 */
  meta: string;
  /** 正在出声。 */
  playing?: boolean;
  /** 收到流却没播（容器不支持等）。 */
  stalled?: boolean;
  /** 没有在投放。 */
  idle?: boolean;
  /** 封面地址，用于模糊底光。 */
  cover?: string | null;
}>();
</script>

<template>
  <article
    class="dev-card"
    :class="{ 'is-playing': playing, 'is-stalled': stalled, 'is-idle': idle }"
  >
    <span v-if="cover" class="art-glow" :style="{ '--art': `url(${cover})` }" />

    <header class="card-head">
      <span class="kind-badge">
        <slot name="badge" />
      </span>

      <span class="head-copy">
        <strong class="dev-name truncate" :title="name">{{ name }}</strong>
        <span class="meta-line">
          <span class="online-dot on" />
          <span class="truncate">{{ meta }}</span>
          <slot name="tags" />
        </span>
      </span>

      <span class="transport">
        <slot name="transport" />
      </span>
    </header>

    <div class="now" :class="{ 'is-empty': !$slots.track }">
      <span class="cover" :class="{ 'is-playing': playing }">
        <img v-if="cover" :src="cover" alt="" />
        <slot v-else name="cover-fallback" />
        <span v-if="playing" class="eq" aria-hidden="true">
          <i /><i /><i />
        </span>
      </span>

      <div class="now-copy">
        <slot name="track" />
      </div>
    </div>

    <slot name="controls" />
  </article>
</template>

<style scoped>
/*
 * 这套样式与 DevicesView 里的 `.dev-card` 刻意保持一致。
 * scoped 样式跨组件拿不到父级定义，所以整块搬过来而不是引用。
 */
.dev-card {
  position: relative;
  display: flex;
  overflow: hidden;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: 22px;
  background: linear-gradient(
    150deg,
    color-mix(in srgb, var(--surface-strong) 86%, transparent),
    color-mix(in srgb, var(--surface) 58%, transparent)
  );
  box-shadow: var(--shadow-sm);
  transition:
    transform var(--dur) var(--ease),
    border-color var(--dur) var(--ease),
    box-shadow var(--dur) var(--ease);
}

.dev-card:hover {
  border-color: var(--border-strong);
  transform: translateY(-3px);
  box-shadow: var(--shadow-md);
}

.dev-card.is-playing {
  border-color: color-mix(in srgb, var(--accent) 34%, transparent);
  box-shadow: 0 22px 44px -30px color-mix(in srgb, var(--accent) 90%, transparent);
}

.dev-card.is-stalled {
  border-color: color-mix(in srgb, var(--warning) 42%, transparent);
}

.dev-card.is-idle {
  opacity: 0.86;
}

.dev-card.is-idle:hover {
  opacity: 1;
}

.art-glow {
  position: absolute;
  top: -70px;
  right: -40px;
  left: -40px;
  height: 210px;
  background-image: var(--art);
  background-position: center 30%;
  background-size: cover;
  filter: blur(42px) saturate(1.2);
  opacity: 0.28;
  pointer-events: none;
}

.dev-card > *:not(.art-glow) {
  position: relative;
  z-index: 1;
}

.card-head {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 10px;
}

.kind-badge {
  display: grid;
  width: 34px;
  height: 34px;
  flex: none;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: color-mix(in srgb, var(--surface) 70%, transparent);
  color: var(--text-muted);
}

.head-copy {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 3px;
}

.dev-name {
  min-width: 0;
  font-size: 13.5px;
  font-weight: 720;
  letter-spacing: -0.01em;
}

.meta-line {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
  color: var(--text-faint);
  font-size: 10.5px;
}

.meta-line > .truncate {
  min-width: 0;
}

.online-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
  background: var(--text-faint);
}

.online-dot.on {
  background: var(--success);
}

.transport {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
}

.now {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 13px;
}

.now.is-empty {
  opacity: 0.86;
}

.cover {
  position: relative;
  display: grid;
  width: 84px;
  height: 84px;
  flex: none;
  overflow: hidden;
  place-items: center;
  border: 1px solid color-mix(in srgb, var(--border) 85%, transparent);
  border-radius: 15px;
  background:
    radial-gradient(circle at 32% 26%, var(--accent-soft), transparent 64%),
    var(--surface);
  color: var(--text-faint);
  box-shadow: 0 14px 26px -18px rgba(0, 0, 0, 0.75);
  transition: box-shadow var(--dur) var(--ease);
}

.cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.cover.is-playing {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  box-shadow:
    0 0 0 1px color-mix(in srgb, var(--accent) 34%, transparent),
    0 16px 30px -18px color-mix(in srgb, var(--accent) 80%, transparent);
}

.eq {
  position: absolute;
  right: 7px;
  bottom: 7px;
  display: flex;
  height: 14px;
  align-items: flex-end;
  gap: 2px;
  padding: 3px 4px;
  border-radius: 6px;
  background: rgba(10, 10, 14, 0.5);
  backdrop-filter: blur(3px);
}

.eq i {
  width: 2.5px;
  height: 100%;
  border-radius: 2px;
  background: #fff;
  transform-origin: bottom;
  animation: eq-bounce 900ms ease-in-out infinite;
}

.eq i:nth-child(2) {
  animation-delay: -0.3s;
}

.eq i:nth-child(3) {
  animation-delay: -0.6s;
}

@keyframes eq-bounce {
  0%,
  100% {
    transform: scaleY(0.32);
  }
  50% {
    transform: scaleY(1);
  }
}

.now-copy {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
