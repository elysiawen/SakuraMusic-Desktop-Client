<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppIcon from '@/components/common/AppIcon.vue';

/**
 * 手动添加局域网设备。
 *
 * 走和其它弹窗一致的壳（`overlay` + `dialog glass-strong`），
 * 而不是在设备列表里内嵌一行输入框：那样会把列表往下挤，
 * 而且和页面里的卡片网格挤在同一块视觉区域里，看不出这是个临时操作。
 */
const props = defineProps<{
  visible: boolean;
  /** 输入提示，由协议注册表给出。 */
  placeholder: string;
  busy?: boolean;
}>();

const emit = defineEmits<{
  (event: 'submit', value: string): void;
  (event: 'close'): void;
}>();

const input = ref<HTMLInputElement | null>(null);
const value = ref('');

const canSubmit = (): boolean => value.value.trim().length > 0 && !props.busy;

function close(): void {
  if (props.busy) return;
  emit('close');
}

function submit(): void {
  if (!canSubmit()) return;
  emit('submit', value.value.trim());
}

function onKeydown(event: KeyboardEvent): void {
  if (!props.visible) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    close();
  }
}

watch(
  () => props.visible,
  async (visible) => {
    if (!visible) return;
    // 每次打开都清空：上次填错的地址留着只会让人误以为已经改好了。
    value.value = '';
    await nextTick();
    input.value?.focus();
  },
);

onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="overlay" @click.self="close">
      <div class="dialog glass-strong" role="dialog" aria-modal="true" aria-label="手动添加设备">
        <header class="dialog-head">
          <div>
            <p class="eyebrow">局域网投放</p>
            <h2>手动添加设备</h2>
          </div>
          <button type="button" class="btn-icon" aria-label="关闭" @click="close">
            <AppIcon name="close" :size="15" />
          </button>
        </header>

        <p class="message">
          设备没被自动扫到时会用到。填它的地址即可——扫描依赖组播，
          跨网段或被交换机过滤时收不到通告，但直连通常仍然通。
        </p>

        <input
          ref="input"
          v-model="value"
          class="input"
          :placeholder="placeholder"
          :disabled="busy"
          @keyup.enter="submit"
        />

        <div class="actions">
          <button type="button" class="btn-cancel" :disabled="busy" @click="close">取消</button>
          <button type="button" class="btn-confirm" :disabled="!canSubmit()" @click="submit">
            {{ busy ? '连接中…' : '添加' }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-overlay);
  display: grid;
  place-items: center;
  padding: 24px;
  background: color-mix(in srgb, var(--bg) 62%, transparent);
  backdrop-filter: blur(6px);
}

.dialog {
  display: flex;
  width: min(420px, 100%);
  flex-direction: column;
  gap: 14px;
  padding: 20px;
  border-radius: var(--radius-xl);
  animation: fade-up var(--dur) var(--ease);
}

.dialog-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.dialog-head .eyebrow {
  margin: 0 0 2px;
  color: var(--accent);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.12em;
}

.dialog-head h2 {
  font-size: 17px;
  font-weight: 700;
}

.btn-icon {
  display: grid;
  width: 28px;
  height: 28px;
  flex: none;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text-muted);
}

.btn-icon:hover {
  color: var(--text);
  border-color: var(--border-strong);
}

.message {
  margin: 0;
  color: var(--text-muted);
  font-size: 12.5px;
  line-height: 1.7;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 6px;
}

.btn-cancel,
.btn-confirm {
  height: 32px;
  padding: 0 15px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-size: 12px;
  font-weight: 650;
  transition:
    border-color var(--dur) var(--ease),
    filter var(--dur) var(--ease);
}

.btn-cancel {
  color: var(--text-muted);
}

.btn-cancel:hover:not(:disabled) {
  border-color: var(--border-strong);
  color: var(--text);
}

.btn-confirm {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-contrast);
}

.btn-confirm:hover:not(:disabled) {
  filter: brightness(1.06);
}

.btn-cancel:disabled,
.btn-confirm:disabled {
  opacity: 0.55;
  cursor: default;
}
</style>
