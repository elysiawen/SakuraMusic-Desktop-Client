<script setup lang="ts">
/**
 * 一行分段选项（一排胶囊按钮，选中的那个高亮）。
 *
 * 8 处选项组原来是同一段 `v-for` + `class="option"` + `:class="{ active }"`
 * 复制，只有数据源和回调不同。这里把「选项数据」和「当前选中值」抽成
 * props，回调统一成 `change`。
 */
interface Option {
  /** 提交给回调的值。 */
  value: string | number;
  /** 按钮上显示的文字。 */
  label: string;
}

const props = withDefaults(
  defineProps<{
    title: string;
    desc?: string;
    /** 可选项。 */
    options: readonly Option[];
    /** 当前选中的值；不匹配任何一项时都不高亮。 */
    modelValue: string | number | null | undefined;
    disabled?: boolean;
  }>(),
  { desc: '', disabled: false },
);

const emit = defineEmits<{ change: [value: string | number] }>();

/**
 * 用字符串比较。
 *
 * 选项的 value 可能是数字（缓存上限 512）也可能是字符串（音质 `'hq'`），
 * 而 `config` 里的值类型不一定和选项完全一致。统一转字符串比较，
 * 避免 `512 === '512'` 这种假阴性导致「明明选中了却不亮」。
 */
function isActive(value: string | number): boolean {
  if (props.modelValue === null || props.modelValue === undefined) return false;
  return String(props.modelValue) === String(value);
}
</script>

<template>
  <div class="row stack">
    <div class="row-copy">
      <strong>{{ title }}</strong>
      <small v-if="$slots.desc"><slot name="desc" /></small>
      <small v-else-if="desc">{{ desc }}</small>
    </div>
    <div class="options">
      <button
        v-for="option in options"
        :key="option.value"
        type="button"
        class="option"
        :class="{ active: isActive(option.value) }"
        :disabled="disabled"
        @click="emit('change', option.value)"
      >
        {{ option.label }}
      </button>
      <!-- 少数选项组末尾还有额外控件（比如「自定义颜色」入口）。 -->
      <slot />
    </div>
  </div>
</template>
