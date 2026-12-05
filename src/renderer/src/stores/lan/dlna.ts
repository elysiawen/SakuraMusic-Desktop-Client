import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import type {
  DlnaNowPlaying,
  DlnaRenderer,
  DlnaTrackInput,
  DlnaVolume,
} from '@shared/ipc';
import type { UnifiedTrack } from '@/api/types';
import { usePlayerStore } from '../player';
import { useToast } from '@/composables/useToast';

/**
 * 局域网 DLNA 设备的投放状态。
 *
 * 与 `devices` store 是两套东西，故意分开：
 *
 * - `devices` 里的设备是**同账号的 Sakura 客户端**，靠网关 SSE 同步，支持跟随、
 *   队列转移、一起听席位；
 * - 这里的设备是**局域网里的哑渲染器**（电视、音箱），网关根本不知道它们存在。
 *   投过去之后只有「放/停/进度/音量」，没有队列，也没法让它跟随。
 *
 * 混在一起会污染 `follow` / `takeSeat` 的判断（它们默认对端也跑着 Sakura），
 * 所以 UI 上并排展示、状态上各管各的。
 */

/** 轮询间隔：局域网里一次 GetPositionInfo 只有几百字节，1.5 秒足够跟上遥控器。 */
const POLL_MS = 1500;
/** 设备没有响应时，连续失败这么多次就停止轮询，别一直骚扰它。 */
const MAX_POLL_FAILURES = 5;

/**
 * 把统一曲目压成 IPC 传输用的输入。
 *
 * 提到模块级是因为 Cast 也要用：两个协议对曲目的需求完全一样，
 * 都是「平台 + 平台内 id + 展示用的元数据」。放在 store 内部
 * 就只能被这一个 store 用到。
 */
export function toInput(track: UnifiedTrack): DlnaTrackInput | null {
  // 渲染器要从 CDN 直接取音频，必须有一个可解析的来源。
  const source = track.sources[0];
  if (!source) return null;
  return {
    key: track.key,
    title: track.title,
    artist: track.artists.map((item) => item.name).join(' / '),
    album: track.album.name,
    cover: track.album.cover ?? null,
    durationMs: track.durationMs,
    platform: source.platform,
    id: source.id,
  };
}

export const useDlnaStore = defineStore('dlna', () => {
  const player = usePlayerStore();
  const toast = useToast();

  const renderers = ref<DlnaRenderer[]>([]);
  const localAddresses = ref<Array<{ address: string; iface: string }>>([]);
  const scanning = ref(false);
  const scanned = ref(false);
  const error = ref('');

  /**
   * 总开关（来自设置页）。
   *
   * 关掉时这里也要跟着停：不清空的话，界面上还挂着上次扫到的设备，
   * 点投放只会收到主进程的「已在设置里关闭」错误。
   */
  const enabled = ref(false);

  /** 正在投放的目标设备 id（null = 没在投）。 */
  const activeId = ref<string | null>(null);
  /** 正在投放的曲目（本地记录，设备侧回读只给标题）。 */
  const castingTrack = ref<{ title: string; artists: string; cover: string | null } | null>(null);

  /** 各设备的实时状态，key 是 rendererId。 */
  const nowPlaying = ref<Record<string, DlnaNowPlaying>>({});
  /** 各设备的音量。`null` 字段表示没读到，不能当成 0。 */
  const volumes = ref<Record<string, DlnaVolume>>({});

  const casting = ref(false);
  /** 正在投送到的设备上，上一次投送是否走了代理（FLAC 的已知问题）。 */
  const lastRoute = ref<'direct' | 'proxy' | null>(null);

  /** 同步开关状态；由 DevicesView 在配置变化时调用。 */
  function setEnabled(next: boolean): void {
    if (enabled.value === next) return;
    enabled.value = next;
    if (!next) {
      // 关掉：停轮询、清列表、退出投放状态。
      stopPolling();
      renderers.value = [];
      nowPlaying.value = {};
      volumes.value = {};
      activeId.value = null;
      castingTrack.value = null;
      lastRoute.value = null;
      scanned.value = false;
    }
  }

  let pollTimer: number | undefined;
  let pollFailures = 0;

  const hasDevices = computed(() => renderers.value.length > 0);
  const activeRenderer = computed(
    () => renderers.value.find((item) => item.id === activeId.value) ?? null,
  );
  const activeState = computed<DlnaNowPlaying | null>(() =>
    activeId.value ? (nowPlaying.value[activeId.value] ?? null) : null,
  );

  /** 投送中且确实在放。 */
  const isCasting = computed(() => activeState.value?.state === 'PLAYING');

  function api() {
    const dlna = window.sakura?.dlna;
    if (!dlna) throw new Error('当前版本不支持投放');
    return dlna;
  }

  function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /* ---------------- 发现 ---------------- */

  async function scan(): Promise<void> {
    // 关掉时不该发组播：主进程会直接拒绝，这里先挡一层省一次往返。
    if (!enabled.value || scanning.value) return;
    scanning.value = true;
    error.value = '';
    try {
      const dlna = api();
      const [found, addresses] = await Promise.all([
        dlna.discover(3000),
        dlna.localAddresses().catch(() => []),
      ]);
      renderers.value = found;
      localAddresses.value = addresses;
      scanned.value = true;
    } catch (cause) {
      error.value = describe(cause);
      // 扫描失败不该清空已有列表：可能只是这次组播丢了。
    } finally {
      scanning.value = false;
    }
  }

  /** 打开面板时调用：有结果就直接用，没结果才扫。 */
  async function ensureScanned(): Promise<void> {
    if (scanned.value) {
      // 后台刷新一次，设备可能刚上线。
      void scan();
      return;
    }
    await scan();
  }

  async function addByLocation(location: string): Promise<boolean> {
    try {
      const added = await api().addByLocation(location);
      if (!renderers.value.some((item) => item.id === added.id)) {
        renderers.value = [...renderers.value, added];
      }
      toast.success(`已加入「${added.name}」`);
      return true;
    } catch (cause) {
      toast.error(describe(cause));
      return false;
    }
  }

  /* ---------------- 投送 ---------------- */

  /** 把当前播放的这首投到设备。 */
  async function castCurrent(rendererId: string): Promise<boolean> {
    const track = player.current;
    if (!track) {
      toast.error('当前没有在放的歌');
      return false;
    }
    return castTrack(rendererId, track);
  }

  async function castTrack(rendererId: string, track: UnifiedTrack): Promise<boolean> {
    const input = toInput(track);
    if (!input) {
      toast.error('这首歌没有可用的音频来源');
      return false;
    }
    if (casting.value) return false;

    casting.value = true;
    try {
      const result = await api().cast(rendererId, input, player.quality);
      if (!result.ok) {
        toast.error(result.error || '投放失败');
        return false;
      }

      activeId.value = rendererId;
      castingTrack.value = {
        title: input.title,
        artists: input.artist,
        cover: input.cover,
      };
      lastRoute.value = result.route;

      // 设备声明不支持这个容器时仍然投了——提醒一句，不然用户只会看到「没声音」。
      if (!result.mimeSupported) {
        toast.error(`设备可能不支持 ${result.mime} 格式`);
      }

      // 投送成功立刻拉一次状态，别让界面空 1.5 秒。
      await refresh(rendererId);
      startPolling();
      return true;
    } catch (cause) {
      toast.error(describe(cause));
      return false;
    } finally {
      casting.value = false;
    }
  }

  /* ---------------- 状态轮询 ---------------- */

  async function refresh(rendererId: string): Promise<void> {
    try {
      const [state, volume] = await Promise.all([
        api().nowPlaying(rendererId),
        api().getVolume(rendererId).catch(() => null),
      ]);
      nowPlaying.value = { ...nowPlaying.value, [rendererId]: state };
      if (volume) volumes.value = { ...volumes.value, [rendererId]: volume };
      pollFailures = 0;
    } catch {
      pollFailures += 1;
      if (pollFailures >= MAX_POLL_FAILURES) stopPolling();
    }
  }

  function startPolling(): void {
    if (pollTimer !== undefined) return;
    pollFailures = 0;
    pollTimer = window.setInterval(() => {
      const id = activeId.value;
      if (!id) return;
      void refresh(id);
    }, POLL_MS);
  }

  function stopPolling(): void {
    if (pollTimer === undefined) return;
    window.clearInterval(pollTimer);
    pollTimer = undefined;
  }

  /* ---------------- 传输控制 ---------------- */

  async function play(): Promise<void> {
    const id = activeId.value;
    if (!id) return;
    try {
      await api().play(id);
      await refresh(id);
    } catch (cause) {
      toast.error(describe(cause));
    }
  }

  async function pause(): Promise<void> {
    const id = activeId.value;
    if (!id) return;
    try {
      await api().pause(id);
      await refresh(id);
    } catch (cause) {
      toast.error(describe(cause));
    }
  }

  async function toggle(): Promise<void> {
    if (isCasting.value) await pause();
    else await play();
  }

  async function stop(): Promise<void> {
    const id = activeId.value;
    if (!id) return;
    try {
      await api().stop(id);
      await refresh(id);
    } catch (cause) {
      toast.error(describe(cause));
    }
  }

  async function seek(seconds: number): Promise<void> {
    const id = activeId.value;
    if (!id) return;
    const target = Math.max(0, Math.floor(seconds));
    const h = Math.floor(target / 3600);
    const m = Math.floor((target % 3600) / 60);
    const s = target % 60;
    const text = `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    try {
      await api().seek(id, text);
      await refresh(id);
    } catch (cause) {
      toast.error(describe(cause));
    }
  }

  /** 退出投放：停掉设备并清空本地状态。 */
  async function release(): Promise<void> {
    const id = activeId.value;
    stopPolling();
    activeId.value = null;
    castingTrack.value = null;
    lastRoute.value = null;
    if (!id) return;
    try {
      await api().stop(id);
    } catch {
      // 设备可能已经掉线，退出投放这件事本身仍然算完成。
    }
  }

  /* ---------------- 音量 ---------------- */

  async function readVolume(rendererId: string): Promise<DlnaVolume | null> {
    try {
      const volume = await api().getVolume(rendererId);
      volumes.value = { ...volumes.value, [rendererId]: volume };
      return volume;
    } catch {
      return null;
    }
  }

  /**
   * 已经提示过「这台设备不支持音量」的设备。
   *
   * 拖动滑杆会连续触发很多次，每次都弹一遍提示会盖满屏幕，
   * 所以每台设备只提醒一次。
   */
  const volumeUnsupported = ref<Record<string, boolean>>({});

  async function setVolume(rendererId: string, value: number): Promise<void> {
    try {
      // 回读实际值：有的设备会把音量夹到自己的上限（比如只到 80）。
      const volume = await api().setVolume(rendererId, value);
      volumes.value = { ...volumes.value, [rendererId]: volume };

      /*
       * 有些设备（实测那台 Redmi 电视）的 SetVolume 是空实现：
       * SOAP 返回 200、响应体正常，但值不变。这是设备侧的限制，
       * 只能在「设了但没生效」时提示一句，否则用户会以为滑杆坏了。
       */
      const ignored = volume.volume !== null && volume.volume !== value;
      if (ignored && !volumeUnsupported.value[rendererId]) {
        volumeUnsupported.value = { ...volumeUnsupported.value, [rendererId]: true };
        toast.error('这台设备不接受音量调节，请用遥控器或电视自己的设置');
      } else if (!ignored && volumeUnsupported.value[rendererId]) {
        // 设备后来又能调了（换了固件 / 换了通道），把标记撤掉。
        const next = { ...volumeUnsupported.value };
        delete next[rendererId];
        volumeUnsupported.value = next;
      }
    } catch (cause) {
      toast.error(describe(cause));
    }
  }

  async function setMute(rendererId: string, mute: boolean): Promise<void> {
    try {
      const volume = await api().setMute(rendererId, mute);
      volumes.value = { ...volumes.value, [rendererId]: volume };
    } catch (cause) {
      toast.error(describe(cause));
    }
  }

  /** 组件卸载时清掉定时器。 */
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
    setEnabled,
    activeId,
    activeRenderer,
    activeState,
    castingTrack,
    casting,
    isCasting,
    lastRoute,
    volumes,
    volumeUnsupported,
    nowPlaying,
    hasDevices,

    // 发现
    scan,
    ensureScanned,
    addByLocation,

    // 投送
    castCurrent,
    castTrack,
    release,
    refresh,

    // 传输
    play,
    pause,
    toggle,
    stop,
    seek,

    // 音量
    readVolume,
    setVolume,
    setMute,

    dispose,
  };
});
