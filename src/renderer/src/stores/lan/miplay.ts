import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import type { MiPlayRenderer, MiPlayRuntimeStatus } from '@shared/ipc';
import { useToast } from '@/composables/useToast';
import { usePlayerStore } from '@/stores/player';
import type { RemoteOutput, RemoteStatus } from './output';
import type { UnifiedTrack } from '@/api/types';

/**
 * 小米妙播渲染进程 store。
 *
 * 与 Cast/Dlna 的根本差异：
 * - Cast/Dlna：renderer 给设备 URL，设备自己拉。设备状态靠 SOAP/MEDIA_STATUS 推送。
 * - MiPlay：renderer 侧 WebCodecs 编码 AAC-LC → 主进程推流管线。
 *   设备状态由主进程掌握（phase、ausWritten 等），我们用 `status()` 兜底轮询即可。
 *
 * 单设备会话，没有 fanout。多设备组播是后续扩展。
 */

export const useMiPlayStore = defineStore('miplay', () => {
  const toast = useToast();

  /* ---------- registry 接口 ---------- */

  const enabled = ref(true); // 按需发现，默认开启

  function setEnabled(next: boolean): void {
    enabled.value = next;
    if (!next && activeId.value) {
      // 关掉时停投放
      void release();
    }
  }

  async function ensureScanned(): Promise<void> {
    if (!enabled.value) return;
    if (!scanned.value) await scan();
  }

  /** 离开页面时停轮询（MiPlay 暂无主动轮询，留空）。 */
  function dispose(): void {
    // 不断开投放：用户切页后音乐该继续放
  }

  /* ---------- state ---------- */

  const renderers = ref<MiPlayRenderer[]>([]);
  const localAddresses = ref<Array<{ address: string; iface: string }>>([]);
  const scanning = ref(false);
  const scanned = ref(false);
  const error = ref('');
  const listenError = ref('');

  /** 当前正在投送的设备 id（MiPlay 初期单设备，不是数组）。 */
  const activeId = ref<string | null>(null);

  /** 各设备的运行期状态（兜底轮询缓存）。 */
  const statuses = ref<Record<string, MiPlayRuntimeStatus>>({});

  /** 有没有一台正在投送（按钮禁用）。 */
  const casting = computed(() => activeId.value !== null);

  /** registry 接口：activeIds 数组（单元素或空）。 */
  const activeIds = computed<string[]>(() => (activeId.value ? [activeId.value] : []));

  const activeRenderer = computed(
    () => renderers.value.find((r) => r.id === activeId.value) ?? null,
  );

  /** registry 接口：正在投送的那首。 */
  const player = usePlayerStore();
  const castingTrack = computed(() => {
    const current = player.current;
    if (!current) return null;
    return {
      title: current.title,
      artists: current.artists?.map((a) => a.name).join('、') ?? '',
      cover: current.album?.cover ?? null,
    };
  });

  /* ---------- 扫描 ---------- */

  async function scan(): Promise<void> {
    scanning.value = true;
    try {
      const [found, addrs] = await Promise.all([
        window.sakura.miplay.discover(5000),
        window.sakura.miplay.localAddresses(),
      ]);
      renderers.value = found;
      localAddresses.value = addrs;
      error.value = '';
      scanned.value = true;

      const err = await window.sakura.miplay.listenError();
      listenError.value = err;
      if (err) toast.error(`mDNS 错误：${err}`);
      if (found.length === 0 && !err) {
        toast.info('没有发现小米妙播设备');
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      error.value = msg;
      toast.error(`扫描失败：${msg}`);
    } finally {
      scanning.value = false;
    }
  }

  /** 手动加一台（用户输 IP）。 */
  async function addByAddress(address: string): Promise<boolean> {
    try {
      const r = await window.sakura.miplay.addByAddress(address);
      const idx = renderers.value.findIndex((x) => x.id === r.id);
      if (idx >= 0) renderers.value[idx] = r;
      else renderers.value.push(r);
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      toast.error(msg);
      return false;
    }
  }

  /**
   * 重启音频管线的回调，由 coordinator 注册。
   *
   * 音频管线（解码 + 编码）住在 composable 里，store 拿不到它。
   * 用注册回调的方式解耦：seek / 切歌时 store 只负责发信号。
   */
  let restartAudio: ((id: string, startMs: number) => void) | null = null;

  function setAudioRestarter(fn: (id: string, startMs: number) => void): void {
    restartAudio = fn;
  }

  /* ---------- 投送 ---------- */

  async function cast(id: string, audioSrc?: string): Promise<MiPlayRuntimeStatus> {
    try {
      const status = await window.sakura.miplay.cast(id, audioSrc);
      activeId.value = id;
      statuses.value[id] = status;
      toast.success(`正在投送到 ${renderers.value.find((r) => r.id === id)?.name ?? id}`);
      return status;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      toast.error(`投送失败：${msg}`);
      throw e;
    }
  }

  /**
   * 取当前播放音频的 URL。
   *
   * 渲染进程自己 fetch 这个地址并用 WebCodecs 解码编码，
   * 所以 `blob:` 和 `data:` 也能用——内容就在本进程内存里。
   */
  function currentAudioSrc(): string | undefined {
    try {
      const src = player.audioElement().src;
      return src || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 把当前这首投到设备上。
   *
   * 走 `attachRemote` 而不是直接 `cast()`：设备要**接管**本机播放器，
   * 否则 `player.seek()` 不会下发定位，拖动进度条对设备无效。
   *
   * 和 Cast/Dlna 一致：
   *   attachRemote(output) → 内部设 remote → 调 output.playTrack()
   *                                        → 我们这边建会话
   */
  async function castCurrent(id: string): Promise<void> {
    const src = currentAudioSrc();
    if (!src) {
      toast.error('当前没有可用的音频地址');
      return;
    }
    console.log('[MiPlay] casting with audioSrc =', src);

    /*
     * 只走 attachRemote 一条路。
     *
     * attachRemote 内部：设 remote → 调 output.playTrack() → 我们的
     * playTrack 建会话 → activeId 变化 → coordinator 的 watcher 起音频管线。
     *
     * 之前这里先自己 cast() 一次、attachRemote 里又走一遍，导致管线
     * 起了两次：第二次的 stop() 把第一次的 token 废掉，最终一个 AU 都没推上去。
     * 日志里两条「重新锚定时钟」（67099 / 67225）就是这两次。
     */
    const attached = await player.attachRemote(outputFor(id));
    if (!attached) {
      console.warn('[MiPlay] 接管播放器失败，进度条将只控制本机');
    }
  }

  async function release(id?: string): Promise<void> {
    const target = id ?? activeId.value;
    if (!target) return;

    // 先摘掉接管，否则 player 还指着这台设备，控制条停在远端模式
    if (player.remote?.targets.includes(target)) {
      await player.detachRemote(false);
    }

    try {
      await window.sakura.miplay.release(target);
    } catch { /* 忽略 */ }
    if (activeId.value === target) activeId.value = null;
    delete statuses.value[target];
  }

  /* ---------- 接管播放器 ---------- */

  /**
   * 把 MiPlay 设备包装成 `RemoteOutput`。
   *
   * 为什么必须做这件事：`player.seek()` 只有在 `player.remote` 非空时
   * 才会把定位下发给设备，否则它只改本机 `<audio>` 的 currentTime。
   * 而 MiPlay 投送时本机是静音的，改它等于什么也没发生——
   * 表现就是「拖动进度条对小米妙播完全无效」。
   *
   * Cast 和 Dlna 都接了 attachRemote，只有 MiPlay 漏了。
   */
  function outputFor(deviceId: string): RemoteOutput {
    const device = renderers.value.find((item) => item.id === deviceId);

    return {
      id: deviceId,
      label: device?.name ?? '小米妙播设备',
      targets: [deviceId],

      /**
       * 开始播放某首曲目。
       *
       * 注意：`attachRemote` 会先设好 `player.remote` 再调这里，
       * 所以**不能**再回头调 `cast()`——那会重新 attach，形成递归。
       *
       * 会话建立和音频管线由 coordinator 负责（它监听 `player.current`
       * 和 `activeId`）。这里只需要确认会话在、并把起点对齐。
       */
      async playTrack(track: UnifiedTrack, startSeconds: number): Promise<boolean> {
        void track;
        void startSeconds; // 起点对齐由 coordinator 的 watcher 负责
        try {
          /*
           * 只负责建会话，别的都不做。
           *
           * 起点对齐交给 coordinator 的 activeId watcher：它读
           * `element.currentTime`，用那个位置起管线并 seekToStart。
           *
           * 这里**绝不能**再 seek 一次——那会 stop() 掉刚起来的管线
           * 再重新解码，而 stop() 会让旧 token 失效，
           * 结果一个 AU 都推不上去（表现为「握手元数据都正常但没声音」）。
           */
          if (activeId.value !== deviceId) await cast(deviceId);
          return true;
        } catch (e) {
          console.error('[MiPlay] playTrack 失败:', e);
          return false;
        }
      },

      async pause(): Promise<void> {
        await pausePlayback();
      },

      async resume(): Promise<void> {
        await resumePlayback();
      },

      /** 拖动进度条会走到这里。 */
      async seek(seconds: number): Promise<void> {
        await seek(seconds);
      },

      status(): RemoteStatus | null {
        const state = statuses.value[deviceId];
        if (!state) return null;
        return {
          // 暂停时 phase 仍是 'streaming'，必须看 paused 才知道真在不在放
          playing: state.phase === 'streaming' && state.paused !== true,
          position: state.positionSeconds ?? 0,
          duration: state.durationSeconds ?? player.duration ?? 0,
          hasMedia: state.phase !== 'stopped' && state.phase !== 'error',
          state: state.phase,
        };
      },

      async refresh(): Promise<boolean> {
        try {
          const next = await window.sakura.miplay.status(deviceId);
          if (!next) return false;
          statuses.value[deviceId] = next;
          return true;
        } catch {
          return false;
        }
      },

      get stopped(): boolean {
        const state = statuses.value[deviceId];
        return !state || state.phase === 'stopped' || state.phase === 'error';
      },

      async setVolume(level: number): Promise<void> {
        await window.sakura.miplay.setVolume(deviceId, level);
      },

      async setMuted(muted: boolean): Promise<void> {
        await window.sakura.miplay.setMuted(deviceId, muted);
      },

      get volume(): number | null {
        // MiPlay 协议不回报音量，读不到就交 null（界面显示「未知」而不是 0）
        return null;
      },

      get muted(): boolean {
        return false;
      },

      async release(): Promise<void> {
        await release(deviceId);
      },
    };
  }

  /* ---------- 播放控制 ---------- */

  async function toggle(): Promise<void> {
    if (!activeId.value) return;
    if (player.playing) await window.sakura.miplay.pause(activeId.value);
    else await window.sakura.miplay.play(activeId.value);
    player.toggle();
  }
  /**
   * seek。
   *
   * MiPlay 是推流模式，电视端没有可寻址的媒体文件，所以 seek 要两头一起动：
   *   1. 主进程重锚时钟（PTS 和进度条从 targetMs 起算）
   *   2. 渲染进程从 targetMs 重新解码编码，推新的一段
   *
   * **不在这里重发元数据。**
   *
   * 之前这里调 `setMediaInfo(id, title, artist)`——那是旧的二元签名，
   * 主进程收到后会重建整条 SetMediaInfo，封面和时长字段全空。
   * 于是用户一拖进度条，电视上的封面就没了、总时长也变成 0。
   *
   * 元数据（含封面/时长/歌词）由 coordinator 的 `pushMediaInfo` 统一负责，
   * 它走的是完整的 `MiPlayMediaInfo` 对象。
   */
  async function seek(seconds: number): Promise<void> {
    const id = activeId.value;
    if (!id) return;

    const targetMs = Math.max(0, Math.round(seconds * 1000));

    /*
     * 两件事并行，不要串行。
     *
     * 1. 主进程重锚时钟（IPC + 发 TIME_OFFSET 给电视）
     * 2. 渲染进程从 targetMs 重新编码
     *
     * 串行的话用户要等「IPC 往返 + RTSP 往返」才开始编码，
     * 拖一下进度条就多卡几百毫秒。两者互不依赖：
     * 管线推 AU 到主进程队列，主进程什么时候开始发由它自己决定。
     */
    const reanchor = window.sakura.miplay.seekToStart(id, targetMs);
    restartAudio?.(id, targetMs);

    try {
      await reanchor;
    } catch (e) {
      console.warn('[MiPlay] seek 重锚时钟失败:', e);
    }
  }
  async function pausePlayback(): Promise<void> {
    if (!activeId.value) return;
    await window.sakura.miplay.pause(activeId.value);
  }
  async function resumePlayback(): Promise<void> {
    if (!activeId.value) return;
    await window.sakura.miplay.play(activeId.value);
  }
  async function setVolume(level: number): Promise<void> {
    if (!activeId.value) return;
    await window.sakura.miplay.setVolume(activeId.value, level);
  }
  async function setMuted(muted: boolean): Promise<void> {
    if (!activeId.value) return;
    await window.sakura.miplay.setMuted(activeId.value, muted);
  }
  async function setMediaInfo(title: string, artist: string): Promise<void> {
    if (!activeId.value) return;
    await window.sakura.miplay.setMediaInfo(activeId.value, title, artist);
  }

  /* ---------- 状态轮询 ---------- */

  /** 兜底拉一次当前活跃设备的状态。 */
  async function pollActive(): Promise<void> {
    if (!activeId.value) return;
    try {
      const s = await window.sakura.miplay.status(activeId.value);
      if (s) statuses.value[s.id] = s;
      if (s && (s.phase === 'stopped' || s.phase === 'error')) {
        activeId.value = null;
      }
    } catch { /* 忽略 */ }
  }

  return {
    // registry 接口
    enabled,
    setEnabled,
    ensureScanned,
    dispose,
    // state
    renderers,
    localAddresses,
    scanning,
    scanned,
    error,
    listenError,
    activeId,
    activeIds,
    statuses,
    castingTrack,
    // computed
    casting,
    activeRenderer,
    // actions
    scan,
    addByAddress,
    cast,
    castCurrent,
    setAudioRestarter,
    outputFor,
    release,
    toggle,
    seek,
    pausePlayback,
    resumePlayback,
    setVolume,
    setMuted,
    setMediaInfo,
    pollActive,
  };
});
