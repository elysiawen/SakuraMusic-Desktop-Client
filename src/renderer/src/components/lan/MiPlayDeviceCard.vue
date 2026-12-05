<script setup lang="ts">
import { computed } from 'vue';
import LanDeviceControls from '@/components/lan/LanDeviceControls.vue';
import type { MiPlayRenderer } from '@shared/ipc';
import { useMiPlayStore } from '@/stores/lan/miplay';
import type { LanCardAdapter } from '@/stores/lan/deviceCard';

/**
 * 小米妙播设备卡片。
 *
 * 与 Cast/DLNA 的根本差异：
 * - Cast/DLNA 是设备自己拉 CDN URL，状态由设备 SOAP/MEDIA_STATUS 主动推
 * - MiPlay 是主进程 AAC 推流，状态由我们自己的 session 掌握
 *   （主进程 status() 轮询拿到 phase：connecting → rtsp_handshake → streaming 等）
 *
 * 所以 adapter.state 不是设备的播放状态，而是我们主进程 session 的运行期状态。
 */

const props = defineProps<{ renderer: MiPlayRenderer }>();

const miplay = useMiPlayStore();

const adapter = computed<LanCardAdapter>(() => {
  const id = props.renderer.id;
  const st = miplay.statuses[id];

  // phase → 统一的 LanPlaybackState.state 词汇
  let stateStr = 'NO_MEDIA_PRESENT';
  if (st) {
    switch (st.phase) {
      case 'streaming':
        stateStr = 'PLAYING';
        break;
      case 'paused':
        stateStr = 'PAUSED_PLAYBACK';
        break;
      case 'connecting':
      case 'bootstrapping':
      case 'preparing':
      case 'waiting_reverse':
      case 'rtsp_handshake':
        stateStr = 'TRANSITIONING';
        break;
      case 'stopped':
      case 'error':
        stateStr = 'STOPPED';
        break;
      default:
        stateStr = st.phase;
    }
  }

  return {
    id,
    activeIds: miplay.activeIds,
    snapshot: st
      ? {
          state: stateStr,
          positionSeconds: st.positionSeconds ?? 0,
          durationSeconds: st.durationSeconds ?? 0,
          hasMedia: st.phase === 'streaming' || st.phase === 'paused',
          title: st.title ?? '',
          artist: st.artist ?? '',
          album: '',
        }
      : null,
    castingTrack: miplay.castingTrack,
    // MiPlay 主进程目前没把音量暴露到 status 里；null = 没读到
    volume: null,
    muted: false,
    casting: miplay.activeId === id,
    // 推流模式下没有直连/代理的概念
    lastRoute: null,
    stateCover: null,
    // MiPlay 没有「设备收到了 URL 但没播」那种卡住，phase 就是真相
    looksStalled: st?.phase === 'error' || st?.phase === 'stopped',
    castCurrent: () => miplay.castCurrent(id),
    toggle: () => miplay.toggle(),
    seek: (seconds: number) => miplay.seek(seconds),
    setVolume: (value) => miplay.setVolume(value),
    setMuted: (muted) => miplay.setMuted(muted),
    release: () => miplay.release(id),
  };
});
</script>

<template>
  <LanDeviceControls
    :name="renderer.name"
    :meta="`${renderer.model} · ${renderer.host}`"
    icon="cast"
    :adapter="adapter"
    stall-hint="主进程推流已停止。如果这台设备之前能正常投送，重新扫描后再试一次。"
  />
</template>
