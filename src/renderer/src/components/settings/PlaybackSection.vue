<script setup lang="ts">
import SettingOptions from '@/components/settings/SettingOptions.vue';
import SettingSection from '@/components/settings/SettingSection.vue';
import { PLATFORMS, QUALITY_LABEL, type Platform, type Quality } from '@/api/types';
import { PLAY_QUALITIES, usePlayerStore, type RouteMode } from '@/stores/player';
import { platformName } from '@/utils/format';

/**
 * 播放偏好：默认音质，以及每个平台的取流方式。
 */
const player = usePlayerStore();

const ROUTE_OPTIONS: Array<{ id: RouteMode; label: string }> = [
  { id: 'auto', label: '智能' },
  { id: 'direct', label: '直连' },
  { id: 'proxy', label: '中转' },
];

const QUALITY_OPTIONS = PLAY_QUALITIES.map((quality) => ({
  value: quality,
  label: QUALITY_LABEL[quality],
}));

function pickQuality(quality: string | number): void {
  void player.setQuality(quality as Quality);
}

function pickRoute(platform: Platform, mode: string | number): void {
  player.setRouteMode(platform, mode as RouteMode);
}

/** 某平台当前的取流方式，默认「智能」。 */
function routeOf(platform: Platform): RouteMode {
  return player.routeMode[platform] ?? 'auto';
}
</script>

<template>
  <SettingSection
    icon="play"
    filled
    title="播放"
    desc="音质降级时播放条会说明原因，不会静默改变你听到的档位。"
  >
    <div class="panel">
      <SettingOptions
        title="默认音质"
        desc="平台没有这一档时会自动降级，并记住你的选择"
        :options="QUALITY_OPTIONS"
        :model-value="player.quality"
        @change="pickQuality"
      />

      <SettingOptions
        v-for="platform in PLATFORMS"
        :key="platform"
        :title="`${platformName(platform)}取流方式`"
        :options="ROUTE_OPTIONS.map((item) => ({ value: item.id, label: item.label }))"
        :model-value="routeOf(platform)"
        @change="pickRoute(platform, $event)"
      >
        <template #desc>
          <template v-if="player.proxyOnly.includes(platform)">
            之前直连失败过，已记住改走中转
          </template>
          <template v-else>直连更省中转带宽；失败会自动回退</template>
        </template>
      </SettingOptions>
    </div>
  </SettingSection>
</template>
