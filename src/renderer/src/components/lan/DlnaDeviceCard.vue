<script setup lang="ts">
import { computed } from 'vue';
import LanDeviceControls from '@/components/lan/LanDeviceControls.vue';
import type { DlnaRenderer } from '@shared/ipc';
import { useDlnaStore } from '@/stores/lan/dlna';
import type { LanCardAdapter } from '@/stores/lan/deviceCard';

/**
 * 一台局域网 DLNA 渲染器（电视 / 音箱 / Soundbar）。
 *
 * 模板和交互全部在 `LanDeviceControls` 里，这里只说明 DLNA 的差异：
 * 一个播放通道、没有队列、没有跟随，音量是 0–100 的整数。
 */

const props = defineProps<{ renderer: DlnaRenderer }>();

const dlna = useDlnaStore();

const adapter = computed<LanCardAdapter>(() => {
  const id = props.renderer.id;
  const state = dlna.nowPlaying[id] ?? null;
  return {
    id,
    activeIds: dlna.activeIds,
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
    castingTrack: dlna.castingTrack,
    volume: dlna.volumes[id]?.volume ?? null,
    muted: dlna.volumes[id]?.mute === true,
    /*
     * 「投送中」读 `pendingIds`，不是 `castingIds`。
     *
     * `castingIds` 是 `castTrack` 的并发锁（它一看到 id 在里面就判定
     * 「这台已经在投」直接返回 false），拿它当界面状态会让投放被自己
     * 挡掉。`pendingIds` 只覆盖「点了投放、还在连」的那段时间。
     */
    casting: dlna.pendingIds.has(id),
    lastRoute: dlna.lastRoute,
    stateCover: null,
    /*
     * 进度 > 0 才算卡住：刚投送的头一两秒设备本来就会报 `STOPPED`，
     * 一律当卡住会让正常投放也闪一下「未播放」。
     */
    looksStalled: state?.state === 'STOPPED' && state.positionSeconds > 0,
    castCurrent: () => dlna.castCurrent(id),
    toggle: () => dlna.toggle(),
    seek: (seconds) => dlna.seek(seconds),
    setVolume: (value) => dlna.setVolume(id, value),
    setMuted: (muted) => dlna.setMute(id, muted),
    release: () => dlna.release(),
    readVolume: () => dlna.readVolume(id),
  };
});
</script>

<template>
  <LanDeviceControls
    :name="renderer.name"
    :meta="`${renderer.model || 'DLNA 设备'} · ${renderer.address}`"
    icon="monitor"
    :adapter="adapter"
    stall-hint="设备收到了地址但没有开始播放。这台设备对部分无损格式（FLAC）解码有问题，换一首标准音质的歌试试。"
  />
</template>
