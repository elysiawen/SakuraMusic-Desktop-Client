<script setup lang="ts">
import SettingSection from '@/components/settings/SettingSection.vue';

/**
 * 快捷键。
 *
 * 纯说明，没有配置项——键位是写死在键盘处理器里的，这里只是列出来。
 */
const SHORTCUTS: Array<{ keys: string[]; label: string }> = [
  { keys: ['Space'], label: '播放 / 暂停' },
  { keys: ['←', '→'], label: '后退 / 前进 5 秒' },
  { keys: ['N', 'P'], label: '下一首 / 上一首' },
  { keys: ['Ctrl', '↑', '↓'], label: '音量 ±5%' },
  { keys: ['M'], label: '静音' },
  { keys: ['Q', 'L'], label: '队列 / 歌词' },
  { keys: ['Ctrl', 'F'], label: '聚焦搜索' },
];
</script>

<template>
  <SettingSection icon="list" title="快捷键" desc="在输入框里不生效，避免打断输入。">
    <div class="panel">
      <div class="shortcuts">
        <div v-for="item in SHORTCUTS" :key="item.label" class="shortcut">
          <span class="keys">
            <kbd v-for="key in item.keys" :key="key">{{ key }}</kbd>
          </span>
          <span>{{ item.label }}</span>
        </div>
      </div>
    </div>
  </SettingSection>
</template>

<style scoped>
.shortcuts {
  display: flex;
  flex-direction: column;
  padding: 4px 18px;
}

.shortcut {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 9px 0;
  color: var(--text-muted);
  font-size: 11.5px;
}

/* 行之间用虚线：比实线轻，不会和卡片边框抢注意力。 */
.shortcut + .shortcut {
  border-top: 1px dashed color-mix(in srgb, var(--border) 72%, transparent);
}

/* 说明靠右对齐：键位宽度不一，右对齐后说明文字能排成一条线。 */
.shortcut > span:last-child {
  margin-left: auto;
  color: var(--text-faint);
  text-align: right;
}

/* 键位组固定宽度，右侧说明才能对齐。 */
.shortcut .keys {
  display: flex;
  min-width: 96px;
  flex: none;
  align-items: center;
  gap: 4px;
}

.shortcut kbd {
  display: inline-flex;
  min-width: 22px;
  height: 21px;
  align-items: center;
  justify-content: center;
  padding: 0 5px;
  border: 1px solid var(--border-strong);
  border-bottom-width: 2px;
  border-radius: 5px;
  background: var(--surface-hover);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 10px;
}
</style>
