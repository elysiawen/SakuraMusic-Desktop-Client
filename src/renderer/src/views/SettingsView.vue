<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue';
import AppIcon from '@/components/common/AppIcon.vue';
import AboutSection from '@/components/settings/AboutSection.vue';
import AppearanceSection from '@/components/settings/AppearanceSection.vue';
import CacheSection from '@/components/settings/CacheSection.vue';
import DesktopSection from '@/components/settings/DesktopSection.vue';
import DeviceSection from '@/components/settings/DeviceSection.vue';
import PlatformSection from '@/components/settings/PlatformSection.vue';
import PlaybackSection from '@/components/settings/PlaybackSection.vue';
import ShortcutSection from '@/components/settings/ShortcutSection.vue';
import { useSettings } from '@/composables/useSettings';
import { useAuthStore } from '@/stores/auth';

/**
 * 设置页。
 *
 * 只剩页头 + 一个账户中心入口 + 八个分段组件。每一段自己管自己的
 * 状态和保存逻辑，这里不做任何协调——它们共用 `useSettings` 里的
 * 同一份 `config`，所以彼此看到的值始终一致。
 */
const auth = useAuthStore();
const { load, replace } = useSettings();

// 托盘菜单、歌词窗口按钮也会改配置：订阅广播，三处状态保持一致。
const offPrefs = window.sakura.lyric.onPrefs(replace);

onMounted(load);

onBeforeUnmount(offPrefs);
</script>

<template>
  <div class="settings-view">
    <header class="head">
      <div>
        <p class="eyebrow">设置</p>
        <h1>偏好</h1>
        <p class="head-desc">
          平台开关会同步到云端；播放偏好、缓存与下载位置只影响这台设备。账号资料与第三方绑定在「账户中心」。
        </p>
      </div>
      <span class="chip">{{ auth.serverLabel }}</span>
    </header>

    <!-- 账号相关都在账户中心，这里只留一个入口 -->
    <RouterLink class="account-link" :to="{ name: 'account' }">
      <span class="account-link-icon"><AppIcon name="user" :size="14" /></span>
      <span class="account-link-copy">
        <strong>账号资料与第三方音乐账号</strong>
        <small>修改昵称、绑定网易云 / QQ 音乐、改密码，都在账户中心</small>
      </span>
      <AppIcon name="chevron-right" :size="14" class="account-link-arrow" />
    </RouterLink>

    <PlatformSection />
    <DeviceSection />
    <AppearanceSection />
    <PlaybackSection />
    <CacheSection />
    <DesktopSection />
    <ShortcutSection />
    <AboutSection />
  </div>
</template>

<style scoped>
.settings-view {
  display: flex;
  max-width: 940px;
  margin: 0 auto;
  flex-direction: column;
  gap: 22px;
  animation: fade-up var(--dur-slow) var(--ease);
}

/* ---------------- 顶部 ---------------- */

.head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 14px;
  padding: 24px 26px;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background:
    radial-gradient(
      520px 220px at 6% 0%,
      color-mix(in srgb, var(--accent) 18%, transparent),
      transparent 72%
    ),
    linear-gradient(
      135deg,
      var(--surface-strong),
      color-mix(in srgb, var(--surface) 40%, transparent)
    );
  box-shadow: var(--shadow-sm);
}

.head h1 {
  margin-top: 4px;
  font-size: 26px;
  font-weight: 800;
  letter-spacing: -0.02em;
}

.head-desc {
  max-width: 560px;
  margin-top: 8px;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.7;
}

/* ---------------- 账户入口 ---------------- */

.account-link {
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 12px 16px;
  border: 1px solid color-mix(in srgb, var(--accent) 18%, var(--border));
  border-radius: var(--radius-lg);
  background: color-mix(in srgb, var(--accent) 6%, transparent);
  color: var(--text);
  transition:
    border-color var(--dur) var(--ease),
    background var(--dur) var(--ease);
}

.account-link:hover {
  border-color: color-mix(in srgb, var(--accent) 42%, transparent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}

.account-link-icon {
  display: grid;
  width: 30px;
  height: 30px;
  flex: none;
  place-items: center;
  border-radius: 10px;
  background: var(--accent-soft);
  color: var(--accent);
}

.account-link-copy {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}

.account-link-copy strong {
  font-size: 12.5px;
  font-weight: 700;
}

.account-link-copy small {
  color: var(--text-faint);
  font-size: 10.5px;
}

.account-link-arrow {
  flex: none;
  color: var(--text-faint);
}
</style>
