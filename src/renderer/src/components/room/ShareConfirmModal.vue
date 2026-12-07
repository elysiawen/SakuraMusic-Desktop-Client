<script setup lang="ts">
import type { EntitlementPlatform } from '@/api/rooms';

/**
 * 借用会员的确认弹窗。
 *
 * 风险由**出借的一方**承担（账号可能被限制），所以同意之前必须把后果说清，
 * 不能一点就走接口。这个框原先只长在一起听页面里，现在顶栏胶囊的通知
 * 也要用它——同一个决定只该有一套措辞。
 *
 * 只负责显示，不碰 store：同意之后做什么由调用方决定
 * （页面里是提交，弹窗里是发命令回主窗口）。
 */
const props = defineProps<{
  /** 非 null 时显示；值决定标题里的平台名。 */
  platform: EntitlementPlatform | null;
}>();

const emit = defineEmits<{
  (event: 'cancel'): void;
  (event: 'confirm'): void;
}>();

const PLATFORM_LABEL: Record<EntitlementPlatform, string> = {
  netease: '网易云音乐',
  qq: 'QQ 音乐',
};

function label(): string {
  return props.platform ? PLATFORM_LABEL[props.platform] : '';
}
</script>

<template>
  <Teleport to="body">
    <div v-if="platform" class="share-mask" @click.self="emit('cancel')">
      <div class="share-modal" role="dialog" aria-modal="true">
        <header class="share-modal-head">
          <p class="eyebrow">会员共享</p>
          <h2>把{{ label() }}的会员借给 TA？</h2>
        </header>

        <p class="share-modal-desc">同意后，TA 会用你的会员权益播放这一平台的歌。</p>

        <ul class="share-points">
          <li class="danger">可能违反平台协议，账号被限制或封禁</li>
          <li>TA 的播放会记在你账号的播放记录里</li>
          <li>会占用你账号的并发设备数</li>
        </ul>

        <p class="share-modal-note">随时可以切回「各自」，或退出房间来终止。</p>

        <footer class="share-modal-foot">
          <button type="button" class="mini" @click="emit('cancel')">取消</button>
          <button type="button" class="mini primary" @click="emit('confirm')">同意共享</button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.share-mask {
  position: fixed;
  z-index: var(--z-overlay);
  display: grid;
  inset: 0;
  place-items: center;
  padding: 24px;
  background: color-mix(in srgb, var(--bg) 62%, transparent);
  backdrop-filter: blur(6px);
}

.share-modal {
  display: flex;
  width: min(420px, 100%);
  flex-direction: column;
  gap: 12px;
  padding: 20px;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--surface-strong);
  box-shadow: var(--shadow-lg);
  animation: fade-up var(--dur) var(--ease);
}

.share-modal h2 {
  margin-top: 3px;
  font-size: 16px;
  font-weight: 750;
}

.share-modal-desc {
  margin: 0;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.7;
}

.share-points {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.share-points li {
  position: relative;
  padding-left: 14px;
  color: var(--text-muted);
  font-size: 11.5px;
  line-height: 1.6;
}

.share-points li::before {
  position: absolute;
  top: 6px;
  left: 2px;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--border-strong);
  content: '';
}

/* 封号风险是这里唯一「可能赔进去」的一条，单独上红。 */
.share-points li.danger {
  color: #e0453a;
}

.share-points li.danger::before {
  background: #e0453a;
}

.share-modal-note {
  margin: 0;
  color: var(--text-faint);
  font-size: 10.5px;
  line-height: 1.6;
}

.share-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

/*
 * 按钮样式要自己带一份。
 *
 * `.mini` 不是全局类，它是各页面 scoped 里各自定义的（一起听、设置、账户
 * 各有一套）。这个框原先长在 `TogetherView` 里，借的是那边的样式；抽成
 * 独立组件之后那边管不到它了，按钮就退化成浏览器默认的样子。
 */
.mini {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 27px;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  background: var(--surface-hover);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 650;
  transition:
    border-color var(--dur) var(--ease),
    color var(--dur) var(--ease),
    background var(--dur) var(--ease);
}

.mini:hover:not(:disabled) {
  border-color: var(--border-strong);
  color: var(--text);
}

.mini:disabled {
  opacity: 0.5;
  cursor: default;
}

.mini.primary {
  border-color: color-mix(in srgb, var(--accent) 35%, transparent);
  background: var(--accent-soft);
  color: var(--accent);
}
</style>
