<script setup lang="ts">
import { onMounted, ref } from 'vue';
import AppIcon from '@/components/common/AppIcon.vue';
import SettingSection from '@/components/settings/SettingSection.vue';
import type { AppInfo } from '@shared/ipc';
import { useSettings } from '@/composables/useSettings';

/**
 * 关于：版本、运行环境、开源致谢、设备 ID。
 *
 * 设备 ID 放在这里是因为它只在排查问题时要看——不占设置页的显眼位置，
 * 但需要时能复制出来。
 */
const { config } = useSettings();

const appInfo = ref<AppInfo | null>(null);

onMounted(async () => {
  try {
    appInfo.value = await window.sakura.getAppInfo();
  } catch {
    appInfo.value = null;
  }
});
</script>

<template>
  <SettingSection icon="shield" title="关于" desc="版本、运行环境与开源致谢。">
    <div class="panel">
      <div class="about-row">
        <span class="about-version">Sakura Music Desktop {{ appInfo?.version ?? '0.1.0' }}</span>
        <span class="about-meta">
          {{ appInfo?.platform ?? '' }} {{ appInfo?.arch ?? '' }} · Electron
          {{ appInfo?.electron ?? '' }}
        </span>
      </div>

      <div class="about-credit">
        <span>
          部分播放页效果（雾笺 / 绘光 / 町景）移植自开源项目
          <a
            class="about-link"
            href="https://github.com/chthollyphile/folia-major"
            target="_blank"
            rel="noopener noreferrer"
          >
            Folia
            <AppIcon name="external" :size="10" />
          </a>
          ，感谢原作者与所有贡献者。
        </span>
      </div>

      <div class="device-id">
        <span class="device-id-label">设备 ID</span>
        <code>{{ config?.deviceId ?? '—' }}</code>
      </div>
    </div>
  </SettingSection>
</template>

<style scoped>
.about-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding: 14px 18px;
}

.about-version {
  font-size: 12.5px;
  font-weight: 700;
}

.about-meta {
  color: var(--text-faint);
  font-size: 10.5px;
}

.about-credit {
  padding: 12px 18px;
  border-top: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
  color: var(--text-faint);
  font-size: 10.5px;
  line-height: 1.8;
}

.about-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--accent);
  font-weight: 650;
  text-decoration: none;
}

.about-link:hover {
  text-decoration: underline;
}

.device-id {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 18px 14px;
  border-top: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
}

.device-id-label {
  flex: none;
  color: var(--text-faint);
  font-size: 10px;
  font-weight: 650;
}

.device-id code {
  overflow: hidden;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
