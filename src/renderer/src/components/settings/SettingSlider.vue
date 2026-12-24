<script setup lang="ts">
/**
 * 一行滑杆。
 *
 * 9 处滑杆原来是同一段 15 行标记复制，区别只有范围、取值和回调。
 *
 * 事件拆成 `preview` / `commit` 两个而不是一个 `change`：这套滑杆的
 * 惯例是拖动时只改本地 store（即时可见），松手才写盘——每拖一格都
 * 写一次配置会让 SQLite 被高频写入，IPC 往返也会拖慢滑杆。
 * 需要预览的传 `preview`，不需要的只接 `commit`。
 */
withDefaults(
  defineProps<{
    title: string;
    desc?: string;
    /** 当前值（滑杆位置）。 */
    value: number;
    min: number;
    max: number;
    step?: number;
    /** 右侧读数，调用方拼好单位（`22px` / `84%`）。 */
    display: string;
    disabled?: boolean;
    /** 从属行：左侧带一道竖线，表示挂在上面那条开关下面。 */
    sub?: boolean;
  }>(),
  { desc: '', step: 1, disabled: false, sub: false },
);

const emit = defineEmits<{
  /** 拖动中，每动一格触发一次。 */
  preview: [value: number];
  /** 松手，可以落盘了。 */
  commit: [value: number];
}>();

function valueOf(event: Event): number {
  return (event.target as HTMLInputElement).valueAsNumber;
}
</script>

<template>
  <div class="row stack" :class="{ sub }">
    <div class="row-copy">
      <strong>{{ title }}</strong>
      <small v-if="$slots.desc"><slot name="desc" /></small>
      <small v-else-if="desc">{{ desc }}</small>
    </div>
    <div class="range-row">
      <input
        class="range"
        type="range"
        :min="min"
        :max="max"
        :step="step"
        :value="value"
        :disabled="disabled"
        @input="emit('preview', valueOf($event))"
        @change="emit('commit', valueOf($event))"
      />
      <span class="range-value">{{ display }}</span>
    </div>
  </div>
</template>
