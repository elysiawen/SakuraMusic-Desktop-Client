import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import type { CastNowPlaying, CastRenderer } from '@shared/ipc';
import type { UnifiedTrack } from '@/api/types';
import { useToast } from '@/composables/useToast';
import { usePlayerStore } from '@/stores/player';
import { toInput } from '@/stores/lan/dlna';

/**
 * 局域网 Cast 设备的状态。
 *
 * 结构与 `dlna.ts` 保持一致（扫描 → 列表 → 投放 → 轮询），
 * 但有一个本质差异：Cast 的状态是设备**推**过来的，不是我们问出来的。
 * 主进程那边收到 MEDIA_STATUS 就会更新缓存，这里只要定期去取缓存即可，
 * 所以轮询间隔可以比 DLNA 松一些。
 */

/** 状态轮询间隔：Cast 推送本身是实时的，这里只是补一次兜底。 */
const POLL_MS = 2000;

/** 连续失败这么多次就停轮询：设备多半断电或换了网段。 */
const MAX_POLL_FAILURES = 4;

export const useCastStore = defineStore('cast', () => {
  const toast = useToast();
  const player = usePlayerStore();

  const renderers = ref<CastRenderer[]>([]);
  /** 本机局域网地址，用于提示当前在哪个网段。 */
  const localAddresses = ref<Array<{ address: string; iface: string }>>([]);
  const scanning = ref(false);
  const scanned = ref(false);
  const error = ref('');

  /** 总开关 + 协议开关都打开时才是 true。 */
  const enabled = ref(false);

  /** 正在投放的设备 id。 */
  const activeId = ref<string | null>(null);
  /** 正在投放的曲目（本地记录，设备回读只有标题）。 */
  const castingTrack = ref<{ title: string; artists: string; cover: string | null } | null>(null);

  /** 各设备的状态，key 是设备 id。 */
  const statuses = ref<Record<string, CastNowPlaying>>({});

  const casting = ref(false);
  const lastRoute = ref<'direct' | 'proxy' | null>(null);

  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pollFailures = 0;

  const hasDevices = computed(() => renderers.value.length > 0);
  const activeRenderer = computed(
    () => renderers.value.find((item) => item.id === activeId.value) ?? null,
  );
  const activeState = computed<CastNowPlaying | null>(() =>
    activeId.value ? (statuses.value[activeId.value] ?? null) : null,
  );
  const isCasting = computed(() => activeId.value !== null);

  /** 同步开关；由 DevicesView 在配置变化时调用。 */
  function setEnabled(next: boolean): void {
    if (enabled.value === next) return;
    enabled.value = next;
    if (!next) {
      stopPolling();
      renderers.value = [];
      statuses.value = {};
      activeId.value = null;
      castingTrack.value = null;
      lastRoute.value = null;
      scanned.value = false;
    }
  }

  /** 扫一轮局域网。 */
  async function scan(): Promise<void> {
    if (!enabled.value || scanning.value) return;
    scanning.value = true;
    error.value = '';
    try {
      // 地址和设备一起取：只开 Cast 时界面也要能显示本机在哪个网段。
      const [found, addresses] = await Promise.all([
        window.sakura.cast.discover(),
        window.sakura.cast.localAddresses().catch(() => []),
      ]);
      renderers.value = found;
      localAddresses.value = addresses;
      scanned.value = true;

      /*
       * 扫完顺手取一次监听状态：mDNS 端口被占用时列表必然是空的，
       * 但那是协议层失败，不是「局域网里没有设备」。不区分的话
       * 用户只会看到「没有找到设备」，完全不知道是 Bonjour 在抢端口。
       */
      error.value = await window.sakura.cast.listenError().catch(() => '');
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : '扫描失败';
    } finally {
      scanning.value = false;
    }
  }

  /** 首次进页面时调：扫过一次之后只做后台刷新。 */
  async function ensureScanned(): Promise<void> {
    if (scanned.value) {
      void scan();
      return;
    }
    await scan();
  }

  /** 手填地址接入。 */
  async function addByAddress(address: string): Promise<boolean> {
    try {
      const device = await window.sakura.cast.addByAddress(address);
      if (!renderers.value.some((item) => item.id === device.id)) {
        renderers.value = [...renderers.value, device];
      }
      toast.success(`已添加「${device.name}」`);
      return true;
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : '添加失败');
      return false;
    }
  }

  /**
   * 把当前播放的歌投到指定设备。
   *
   * 曲目信息从播放器取；地址由主进程解析，设备直连 CDN 取流。
   * `toInput` 与 DLNA 共用——两个协议对曲目的需求完全一样。
   */
  async function castCurrent(deviceId: string): Promise<boolean> {
    const track = player.current;
    if (!track) {
      toast.error('当前没有在放的歌');
      return false;
    }
    return castTrack(deviceId, track);
  }

  /** 投一首指定的歌。 */
  async function castTrack(deviceId: string, track: UnifiedTrack): Promise<boolean> {
    const input = toInput(track);
    if (!input) {
      toast.error('这首歌没有可用的音频来源');
      return false;
    }
    if (casting.value) return false;

    casting.value = true;
    try {
      const result = await window.sakura.cast.cast(deviceId, input, player.quality);
      activeId.value = deviceId;
      lastRoute.value = result.route;
      castingTrack.value = {
        title: input.title,
        artists: input.artist,
        cover: input.cover,
      };
      // 投送成功立刻拉一次状态，别让界面空一个轮询周期。
      await refresh(deviceId);
      startPolling();
      toast.success(`已投到「${activeRenderer.value?.name ?? '设备'}」`);
      return true;
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : '投放失败');
      return false;
    } finally {
      casting.value = false;
    }
  }

  /** 读一台设备的状态。 */
  async function refresh(deviceId: string): Promise<void> {
    try {
      const status = await window.sakura.cast.status(deviceId);
      if (status) {
        statuses.value = { ...statuses.value, [deviceId]: status };
      }
      pollFailures = 0;
    } catch {
      pollFailures += 1;
      if (pollFailures >= MAX_POLL_FAILURES) stopPolling();
    }
  }

  /** 开始轮询当前投放设备的状态。 */
  function startPolling(): void {
    stopPolling();
    pollFailures = 0;
    pollTimer = setInterval(() => {
      const id = activeId.value;
      if (!id) return;
      void refresh(id);
    }, POLL_MS);
  }

  function stopPolling(): void {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function play(): Promise<void> {
    const id = activeId.value;
    if (!id) return;
    try {
      await window.sakura.cast.play(id);
      await refresh(id);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : '播放失败');
    }
  }

  async function pause(): Promise<void> {
    const id = activeId.value;
    if (!id) return;
    try {
      await window.sakura.cast.pause(id);
      await refresh(id);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : '暂停失败');
    }
  }

  /** 播放/暂停切换。 */
  async function toggle(): Promise<void> {
    const state = activeState.value?.state;
    if (state === 'PLAYING') await pause();
    else await play();
  }

  async function seek(seconds: number): Promise<void> {
    const id = activeId.value;
    if (!id) return;
    try {
      await window.sakura.cast.seek(id, seconds);
      await refresh(id);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : '调整进度失败');
    }
  }

  async function setVolume(deviceId: string, level: number): Promise<void> {
    try {
      await window.sakura.cast.setVolume(deviceId, level);
      // 本地先记下来，免得滑杆在下一轮状态回来前弹回去。
      const current = statuses.value[deviceId];
      if (current) {
        statuses.value = { ...statuses.value, [deviceId]: { ...current, volume: level } };
      }
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : '调整音量失败');
    }
  }

  async function setMuted(deviceId: string, muted: boolean): Promise<void> {
    try {
      await window.sakura.cast.setMuted(deviceId, muted);
      const current = statuses.value[deviceId];
      if (current) {
        statuses.value = { ...statuses.value, [deviceId]: { ...current, muted } };
      }
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : '切换静音失败');
    }
  }

  /** 退出投放：停掉设备上的接收器。 */
  async function release(): Promise<void> {
    const id = activeId.value;
    if (!id) return;
    stopPolling();
    try {
      await window.sakura.cast.release(id);
    } catch {
      // 设备可能已经断开，退出投放不需要报错打扰用户。
    }
    activeId.value = null;
    castingTrack.value = null;
    lastRoute.value = null;
    const next = { ...statuses.value };
    delete next[id];
    statuses.value = next;
  }

  /** 离开页面时清理。 */
  function dispose(): void {
    stopPolling();
  }

  return {
    // 状态
    renderers,
    localAddresses,
    scanning,
    scanned,
    error,
    enabled,
    activeId,
    castingTrack,
    statuses,
    casting,
    lastRoute,
    // 计算
    hasDevices,
    activeRenderer,
    activeState,
    isCasting,
    // 动作
    setEnabled,
    scan,
    ensureScanned,
    addByAddress,
    castCurrent,
    castTrack,
    refresh,
    startPolling,
    stopPolling,
    play,
    pause,
    toggle,
    seek,
    setVolume,
    setMuted,
    release,
    dispose,
  };
});
