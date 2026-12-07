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
    /*
     * 音量从 status 里读，单位换算到 0..100（`LanDeviceControls` 用整数百分比）。
     *
     * 之前这里硬编码 `null`，注释说「主进程没把音量暴露到 status 里」——
     * 那是旧状态，现在主进程握手后会 `GET_VOLUME(0x000e)` 读一次，
     * 之后每次 `setVolume` 都会把新值写回，`status.volume` 一直有值。
     *
     * `undefined`（还没读到）和 `0`（真的静音）必须分开，所以用 `??` 而不是 `||`。
     */
    volume: st?.volume === undefined ? null : Math.round(st.volume),
    /*
     * 静音状态只能从音量推导。
     *
     * MiPlay **没有独立的静音命令**——`SET_VOLUME(0x000c)` 只有音量值，
     * 静音就是把音量设成 0。所以协议层没有 `muted` 这个字段可读。
     *
     * 之前这里硬编码 `false`，后果是图标永远显示「音量」、点击永远走
     * 「静音」分支：用户点了静音图标不变，再点一次还是「静音」，
     * 看起来像按钮坏了。
     *
     * `volume === 0` 就当静音。读到 `undefined`（还没读到）时不算静音，
     * 否则刚连上会闪一下静音图标。
     */
    muted: st?.volume === 0,
    /*
     * 这台设备是否**正在投送中**（点了投放、还在握手）。
     *
     * 之前这里写的是 `activeIds.includes(id)`——那是「会话已建立」，
     * 不是「连接中」。妙播握手要两三秒，那段时间卡片什么变化都没有，
     * 用户会以为没反应反复点，每点一次就多发一轮握手。
     *
     * 现在读 `pendingIds`：`castCurrent` / `addTarget` 入口就把它加进去，
     * `finally` 里清掉。按钮因此会立刻变「投送中」并禁用。
     */
    casting: miplay.pendingIds.has(id),
    // 推流模式下没有直连/代理的概念
    lastRoute: null,
    stateCover: null,
    /*
     * 只把 `error` 算卡住。
     *
     * `stopped` 是**正常结束**（这首放完了、或者用户退出投放），
     * 不是异常。之前把它也算进来，卡片上会挂一条黄色警告条，
     * 用户看到的像是「出错了」——但那时设备只是放完了。
     *
     * 设备**意外断开**走的是统一 toast（见 `miplay.ts` 的
     * `onSessionEnded`），不在卡片里提示。
     */
    looksStalled: st?.phase === 'error',
    castCurrent: () => {
      /*
       * 已经在投别的设备 → 追加这一台，不打断现有的。
       *
       * 这是多设备投放的主要入口：用户先点一台开始投，再点另一台
       * 的「投放」，两台一起放。第一次点击走完整投送流程。
       */
      if (miplay.activeIds.length > 0 && !miplay.activeIds.includes(id)) {
        void miplay.addTarget(id);
        return;
      }
      void miplay.castCurrent(id);
    },
    toggle: () => miplay.toggle(),
    seek: (seconds: number) => miplay.seek(seconds),
    setVolume: (value) => miplay.setVolumeFor(id, value),
    setMuted: (muted) => miplay.setMuted(muted),
    release: () => miplay.release(id),
  };
});

/*
 * 卡片标题和副标题。
 *
 * 名字有两个来源，优先级不同：
 *   1. `renderer.miName` —— 发现阶段就查到的米家名字（「客厅电视」），
 *      不投送也能显示。这是用户最认得的。
 *   2. `status.deviceInfo.miName` —— 投送后又查了一次，可能有更新。
 *   3. `renderer.name` —— mDNS 名字（`SoundFlow-Pad`），协议层标识。
 *   4. 型号 / IP 兜底。
 *
 * 之前只看 `status.deviceInfo`，所以**投送前显示 IP**——那正是用户截图上
 * `192.168.50.146` 的原因。
 *
 * 用 computed 而不是直接算，是因为 `miplay.statuses[id]` 会随轮询更新，
 * 设备信息读回来之后标题要自动刷新。
 */
const displayName = computed(() => {
  const st = miplay.statuses[props.renderer.id];
  const info = st?.deviceInfo;
  const r = props.renderer;
  // 端口扫描兜底的名字就是 IP，没意义，别当名字用
  const isIpLike = /^\d{1,3}(\.\d{1,3}){3}$/.test(r.name);
  const model = (info?.model || r.model || '').trim();
  return (
    info?.miName ||          // 投送后查到的（最新）
    r.miName ||              // 发现阶段查到的
    (isIpLike ? undefined : r.name) ||  // mDNS 名字，仅当不是 IP
    model ||
    r.name                   // IP 兜底
  );
});

const displayMeta = computed(() => {
  const st = miplay.statuses[props.renderer.id];
  const info = st?.deviceInfo;
  const r = props.renderer;
  const name = displayName.value;
  const parts: string[] = [];
  /*
   * 型号。两个坑：
   *
   * 1. `model` 可能是空串——端口扫描/手动添加的设备不知道型号，
   *    主进程填的是 `''` 而不是 `'MiPlay'`（那是协议名，不是型号）。
   *
   * 2. mDNS 兜底的型号是**主机名前缀**（`LX06` / `L17A-1915`），
   *    那是小米内部的机型代码，对用户毫无意义，显示出来只是噪音。
   *    只有 `GET_DEVICE_INFO` 报的型号（如 "Android TV"）才是人话。
   *    所以优先用 `info.model`，它没有就不显示，不拿主机名前缀凑数。
   */
  const model = (info?.model || '').trim();
  if (model && model !== name) parts.push(model);
  /*
   * 房间名优先，没有就退到地址。
   *
   * 这里**不能**写成 `else if (!info) parts.push(host)`——
   * 那样只要读到设备信息（哪怕只有一个 miName、没有 roomName），
   * 副标题就只剩型号，地址彻底丢了。排查问题时反而更麻烦。
   */
  parts.push(info?.roomName || r.roomName || r.host);
  return parts.join(' · ');
});
</script>

<template>
  <LanDeviceControls
    :name="displayName"
    :meta="displayMeta"
    icon="miplay"
    :adapter="adapter"
    stall-hint="主进程推流已停止。如果这台设备之前能正常投送，重新扫描后再试一次。"
  />
</template>
