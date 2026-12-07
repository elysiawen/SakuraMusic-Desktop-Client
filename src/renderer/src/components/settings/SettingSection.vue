<script setup lang="ts">
import AppIcon from '@/components/common/AppIcon.vue';

/**
 * 一个设置分组：图标 + 标题 + 说明，右侧可选操作。
 *
 * 原来每段都是十几行重复的 `<section class="section"><header
 * class="section-head">…`，设置页八段加上账户页六段，纯样板近百行。
 * 抽出来之后每段只剩「标题、说明、内容」三个真正会变的东西。
 */
withDefaults(
  defineProps<{
    /** 段标题。 */
    title: string;
    /** 标题下的一行说明。 */
    desc?: string;
    /** AppIcon 的名字。 */
    icon: string;
    /** 图标是否用实心（少数图标需要）。 */
    filled?: boolean;
    /** 危险分组：图标用 danger 色。 */
    danger?: boolean;
    /**
     * 锚点名。设了之后这一段的 `id` 就是 `setting-<anchor>`，
     * 外部可以用 `#setting-<anchor>` 直接滚到这里。
     */
    anchor?: string;
  }>(),
  { desc: '', filled: false, danger: false, anchor: '' },
);
</script>

<template>
  <section :id="anchor ? `setting-${anchor}` : undefined" class="section">
    <header class="section-head">
      <div class="section-title">
        <span class="section-icon" :class="{ 'is-danger': danger }">
          <AppIcon :name="icon" :size="14" :filled="filled" />
        </span>
        <div>
          <h2>{{ title }}</h2>
          <p v-if="desc">{{ desc }}</p>
        </div>
      </div>
      <!-- 右侧状态徽标 / 操作按钮，由调用方决定放什么。 -->
      <slot name="action" />
    </header>

    <slot />
  </section>
</template>
