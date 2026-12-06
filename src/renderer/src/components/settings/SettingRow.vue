<script setup lang="ts">
/**
 * 一行设置：左边标题 + 说明，右边控件。
 *
 * 这是整个设置页出现最多的结构（原来 32 处手写 `row` + `row-copy`）。
 * 右侧控件通过默认插槽传入，所以开关、按钮、输入框、选项组都能用。
 */
withDefaults(
  defineProps<{
    /** 行标题。 */
    title: string;
    /** 标题下的说明；为空则不渲染。 */
    desc?: string;
    /**
     * 控件换到标题下方并占满整行。
     *
     * 滑杆、多按钮选项组这类需要横向空间的用它；开关、单个按钮用默认的
     * 左右布局。
     */
    stack?: boolean;
    /** 从属行：左侧带一道竖线，表示挂在上面那条说明下面。 */
    sub?: boolean;
  }>(),
  { desc: '', stack: false, sub: false },
);
</script>

<template>
  <div class="row" :class="{ stack, sub }">
    <div class="row-copy">
      <strong>{{ title }}</strong>
      <!--
        说明既支持纯文本（`desc`），也支持插槽：有些行的说明里要放
        条件分支或链接，纯文本表达不了。
      -->
      <small v-if="$slots.desc"><slot name="desc" /></small>
      <small v-else-if="desc">{{ desc }}</small>
    </div>
    <slot />
  </div>
</template>
