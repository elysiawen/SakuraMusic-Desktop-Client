<script setup lang="ts">
/**
 * 一行开关。
 *
 * 开关的 `<label class="switch"><input><span class="track">` 这段标记
 * 原来重复了 9 次，且每次都要手写 `($event.target as HTMLInputElement).checked`
 * 这串类型断言。收进来之后调用方只关心「当前值」和「变化后做什么」。
 */
withDefaults(
  defineProps<{
    title: string;
    desc?: string;
    /** 当前是否开启。 */
    checked: boolean;
    /** 禁用（保存中、或依赖项没开）。 */
    disabled?: boolean;
    /** 从属行：左侧带一道竖线，表示挂在上面那条开关下面。 */
    sub?: boolean;
  }>(),
  { desc: '', disabled: false, sub: false },
);

const emit = defineEmits<{ change: [value: boolean] }>();

function onChange(event: Event): void {
  emit('change', (event.target as HTMLInputElement).checked);
}
</script>

<template>
  <div class="row" :class="{ sub }">
    <div class="row-copy">
      <strong>{{ title }}</strong>
      <small v-if="$slots.desc"><slot name="desc" /></small>
      <small v-else-if="desc">{{ desc }}</small>
    </div>
    <label class="switch">
      <input type="checkbox" :checked="checked" :disabled="disabled" @change="onChange" />
      <span class="track" />
    </label>
  </div>
</template>
