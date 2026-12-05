<script setup lang="ts">
import { computed } from 'vue';
import LanDeviceControls from '@/components/lan/LanDeviceControls.vue';
import type { CastRenderer } from '@shared/ipc';
import { useCastStore } from '@/stores/lan/cast';
import type { LanCardAdapter } from '@/stores/lan/deviceCard';

/**
 * 一台局域网 Google Cast 设备。
 *
 * 与 DLNA 卡片只差一份 adapter：Cast 的状态由设备推送、音量的内部单位是
 * 0..1（这里统一换成 0–100），而且没有独立的「读音量」调用。
 */

const props = defineProps<{ renderer: CastRenderer }>();

const cast = useCastStore();

const adapter = computed<LanCardAdapter>(() => {
  const id = props.renderer.id;
  const state = cast.statuses[id] ?? null;
  return {
    id,
    activeIds: cast.activeIds,
    snapshot: state
      ? {
          state: state.state,
          positionSeconds: state.positionSeconds,
          durationSeconds: state.durationSeconds,
          hasMedia: state.hasMedia,
          title: state.title,
          artist: state.artist,
          album: state.album,
        }
      : null,
    castingTrack: cast.castingTrack,
    volume: state ? Math.round(state.volume * 100) : null,
    muted: state?.muted === true,
    casting: cast.castingIds.has(id),
    lastRoute: cast.lastRoute,
    stateCover: state?.coverUrl ?? null,
    /*
     * 不能加「进度 > 0」：接收器 LOAD 失败时进度一直是 0，
     * 加了那个条件就永远提示不出「格式不支持」。
     */
    looksStalled: state?.state === 'STOPPED',
    castCurrent: () => cast.castCurrent(id),
    toggle: () => cast.toggle(),
    seek: (seconds) => cast.seek(seconds),
    setVolume: (value) => cast.setVolume(id, value / 100),
    setMuted: (muted) => cast.setMuted(id, muted),
    release: () => cast.release(),
  };
});
</script>

<template>
  <LanDeviceControls
    :name="renderer.name"
    :meta="`${renderer.model} · ${renderer.host}`"
    icon="cast"
    :adapter="adapter"
    stall-hint="设备收到了地址但没有开始播放。Cast 对部分无损格式解码支持有限，换一首标准音质的歌试试。"
  />
</template>
