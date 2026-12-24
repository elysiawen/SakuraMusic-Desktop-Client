<script setup lang="ts">
import AppIcon from '@/components/common/AppIcon.vue';
import SettingSection from '@/components/settings/SettingSection.vue';
import {
  CAPABILITIES,
  CAPABILITY_HINT,
  CAPABILITY_LABEL,
  type Capability,
  type Platform,
} from '@/api/types';
import { useToast } from '@/composables/useToast';
import { usePreferencesStore } from '@/stores/preferences';

/**
 * 平台开关。
 *
 * 每个平台一行总开关 + 一组能力勾选。能力项在平台关掉时整体降透明度
 * 并禁用——不是隐藏：用户需要看到「关掉之后会失去什么」，才能判断
 * 要不要关。
 */
const preferences = usePreferencesStore();
const toast = useToast();

function togglePlatform(platform: Platform, next: boolean): void {
  const error = preferences.setPlatformEnabled(platform, next);
  if (error) toast.error(error);
}

function toggleCapability(platform: Platform, capability: Capability, next: boolean): void {
  const error = preferences.setEnabled(platform, capability, next);
  if (error) toast.error(error);
}

function supportedCapabilities(platform: Platform): Capability[] {
  return CAPABILITIES.filter((capability) => preferences.supports(platform, capability));
}
</script>

<template>
  <SettingSection
    icon="sparkles"
    title="平台开关"
    desc="关掉的平台不参与搜索、推荐与歌单聚合，能力开关决定「能拿它做什么」。"
  >
    <template #action>
      <span class="sync" :class="{ 'is-error': preferences.cloudError }">
        <template v-if="preferences.syncing">正在同步…</template>
        <template v-else-if="preferences.cloudError">{{ preferences.cloudError }}</template>
        <template v-else>已同步到云端</template>
      </span>
    </template>

    <div class="panel">
      <article v-for="item in preferences.manifest" :key="item.platform" class="platform">
        <div class="row">
          <div class="row-copy">
            <strong>{{ item.label }}</strong>
            <small>
              {{
                preferences.isPlatformEnabled(item.platform)
                  ? '已启用'
                  : '已停用 · 不参与搜索与推荐'
              }}
            </small>
          </div>
          <label class="switch">
            <input
              type="checkbox"
              :checked="preferences.isPlatformEnabled(item.platform)"
              @change="togglePlatform(item.platform, ($event.target as HTMLInputElement).checked)"
            />
            <span class="track" />
          </label>
        </div>

        <div class="caps" :class="{ muted: !preferences.isPlatformEnabled(item.platform) }">
          <label
            v-for="capability in supportedCapabilities(item.platform)"
            :key="capability"
            class="cap"
          >
            <input
              type="checkbox"
              class="cap-input"
              :checked="preferences.switches[item.platform][capability]"
              :disabled="!preferences.isPlatformEnabled(item.platform)"
              @change="
                toggleCapability(
                  item.platform,
                  capability,
                  ($event.target as HTMLInputElement).checked,
                )
              "
            />
            <span class="cap-box">
              <AppIcon name="check" :size="10" :stroke-width="3" />
            </span>
            <span class="cap-copy">
              <strong>{{ CAPABILITY_LABEL[capability] }}</strong>
              <small>{{ CAPABILITY_HINT[capability] }}</small>
            </span>
          </label>
        </div>
      </article>
    </div>
  </SettingSection>
</template>

<style scoped>
.platform + .platform {
  border-top: 1px solid var(--border);
}

/* 平台行紧贴下面的能力组，底部留白交给 `.caps`。 */
.platform .row {
  padding-bottom: 6px;
}

/* 悬停高亮整行在这里会干扰「能力项也属于这个平台」的读法。 */
.platform .row:hover {
  background: transparent;
}

/* 能力项是从属行：和设置页的 sub 行一致，左侧缩进并带一道竖线。 */
.caps {
  position: relative;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 2px 20px;
  padding: 0 18px 14px 34px;
  transition: opacity var(--dur) var(--ease);
}

.caps::before {
  position: absolute;
  top: 0;
  bottom: 14px;
  left: 20px;
  width: 1px;
  background: var(--border-strong);
  content: '';
}

.caps.muted {
  opacity: 0.45;
}

/* 能力项不做成带边框的小盒子，朴素勾选行更省视觉噪声。 */
.cap {
  position: relative;
  display: flex;
  min-width: 0;
  align-items: flex-start;
  gap: 9px;
  padding: 6px 0;
  cursor: pointer;
  border-radius: var(--radius-sm);
}

.cap-input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
}

.cap-box {
  display: grid;
  width: 16px;
  height: 16px;
  flex: none;
  margin-top: 1px;
  place-items: center;
  border: 1px solid var(--border-strong);
  border-radius: 5px;
  background: transparent;
  color: transparent;
  transition:
    background var(--dur-fast) var(--ease),
    border-color var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}

.cap:hover .cap-box {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border-strong));
}

.cap-input:checked + .cap-box {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-contrast);
}

.cap-input:focus-visible + .cap-box {
  outline: 2px solid color-mix(in srgb, var(--accent) 45%, transparent);
  outline-offset: 2px;
}

.cap-input:disabled + .cap-box {
  opacity: 0.5;
}

.cap-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 1px;
}

.cap-copy strong {
  font-size: 11.5px;
  font-weight: 650;
}

.cap-copy small {
  color: var(--text-faint);
  font-size: 10px;
  line-height: 1.5;
}
</style>
