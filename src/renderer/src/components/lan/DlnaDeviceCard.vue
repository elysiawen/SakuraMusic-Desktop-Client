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
    /*
     * **按设备取，不能用 `dlna.castingTrack`。**
     *
     * 那个是「主设备正在放的那首」。一旦「A 单次投送 + B 跟随本机」并存，
     * 它会指向 B（桌面端那首），A 的卡片就会显示桌面端的歌名、封面，
     * 进度条总长也变成桌面端那首的长度——看起来像「投 B 把 A 也带过去了」。
     */
    castingTrack: dlna.castingTrackOf(id),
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
    // 同 `castingTrack`：按设备取，否则 A 的卡片会挂上 B 的中转提示。
    lastRoute: dlna.lastRouteOf(id),
    stateCover: null,
    /*
     * 进度 > 0 才算卡住：刚投送的头一两秒设备本来就会报 `STOPPED`，
     * 一律当卡住会让正常投放也闪一下「未播放」。
     */
    looksStalled: state?.state === 'STOPPED' && state.positionSeconds > 0,
    castCurrent: () => dlna.castCurrent(id),
    /*
     * 播放 / 暂停和拖动都**只作用于这台**。
     *
     * 接管模式下卡片走的是 `player.toggle()` / `player.seek()`（见
     * `useLanDeviceCard.onToggle`），根本不会调到这里；调到这里的一定是
     * 单次投送。而单次投送可以和「跟随本机」的设备并存，用整组版本
     * （`dlna.toggle` / `dlna.seek`）会把另一组也一起停了。
     */
    toggle: () => dlna.toggleFor(id),
    seek: (seconds) => dlna.seekOn(id, seconds),
    setVolume: (value) => dlna.setVolume(id, value),
    setMuted: (muted) => dlna.setMute(id, muted),
    /*
     * **带 id。** 不带的话 `release()` 是「退出全部」，而卡片上那颗电源
     * 只该停这一台——「A 单次投送 + B 跟随本机」并存时，按 A 的电源
     * 会把 B 也一起停了。
     *
     * 接管模式下走不到这里（`useLanDeviceCard.release` 会先看
     * `ownedByPlayer` 并交给 `player.removeRemoteTarget`）。
     */
    release: () => dlna.release(id),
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
