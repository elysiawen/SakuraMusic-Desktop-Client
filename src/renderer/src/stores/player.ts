import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';
import { musicApi } from '@/api';
import { usePreferencesStore } from '@/stores/preferences';
import { useAuthStore } from '@/stores/auth';
import {
  PREMIUM_QUALITIES,
  qualityLabel,
  type LyricResult,
  type Platform,
  type Quality,
  type TrackSource,
  type UnifiedTrack,
  type VipShareMode,
} from '@/api/types';
import type { AudioCacheState } from '@shared/ipc';
import { offlineApi } from '@/api/offline';
import { useToast } from '@/composables/useToast';
import { cachedImage } from '@/utils/cacheImage';
import { useOfflineStore } from './offline';
import type { RemoteOutput } from './lan/output';
import { createFanoutOutput, isGroupOutput } from './lan/fanout';
import {
  PLAY_QUALITIES,
  isQuality,
  pickSource,
  type PersistedPlayerState,
  type PlayMode,
  type RadioState,
  type RepeatMode,
  type RouteMode,
  type SharedSourceProvider,
  type SharedStream,
} from './player/types';
import {
  armIntent,
  clearIntent,
  emptyIntent,
  judgeIntent,
} from './player/volumeIntent';
import { resolvePlaybackSource, type PlaybackSource } from './player/resolveSource';

export type { PlayMode, RadioState, RepeatMode, RouteMode, SharedSourceProvider, SharedStream };
export { PLAY_QUALITIES };

const STORAGE_KEY = 'sakura.player';
/** 落盘保留的队列上限（Android 端的 PlaybackSessionStore 用的是同一个数）。 */
const MAX_PERSISTED_QUEUE = 200;
/**
 * 只剩最后一首时才补下一批：首页那 3 首（QQ 是 5 首）要按顺序放完，
 * 别刚点开就打请求。留一整首歌的时间给网络，足够接上、不会断歌。
 */
const RADIO_REFILL_AHEAD = 0;
/** 续播失败后的冷却：别让 timeupdate 每 250ms 就重试一次，把上游打进风控。 */
const RADIO_RETRY_MS = 20_000;
/**
 * loading 的保险丝：快速切歌时旧的 waiting / error 事件可能把它点亮后没人再清。
 * 超过这个时间就强制收掉，保证播放键不会一直转圈。
 */
const LOADING_WATCHDOG_MS = 10_000;

function capQueue(queue: UnifiedTrack[], index: number): { queue: UnifiedTrack[]; index: number } {
  if (queue.length <= MAX_PERSISTED_QUEUE) return { queue, index };
  const at = Math.min(Math.max(0, index), queue.length - 1);
  const half = Math.floor(MAX_PERSISTED_QUEUE / 2);
  const start = Math.min(Math.max(0, at - half), queue.length - MAX_PERSISTED_QUEUE);
  return { queue: queue.slice(start, start + MAX_PERSISTED_QUEUE), index: at - start };
}

function loadPersisted(): PersistedPlayerState {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as PersistedPlayerState;
  } catch {
    return {};
  }
}

/**
 * 播放器。
 *
 * 与 web 版的差异：音频只有一个同源地址 `/media/<id>`，直连/CDN 请求头/代理回退
 * 全部由主进程 BFF 处理。这里只负责队列、进度、歌词与系统媒体控制。
 */
export const usePlayerStore = defineStore('player', () => {
  const persisted = loadPersisted();
  const toast = useToast();
  const offline = useOfflineStore();

  let audio: HTMLAudioElement | null = null;
  /** 沉浸歌词页的频谱：audio 接进 Web Audio 图后常驻，两个变量记接线结果。 */
  let audioCtx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let pendingSeek = 0;
  let resolvingSource = false;
  let loadToken = 0;
  /** 上一轮还在路上的地址解析；切歌时直接掐掉，别留一串会被中途打断的在途流。 */
  let resolveAbort: AbortController | null = null;
  let loadedKey: string | null = null;
  let directFallback: string | null = null;
  let persistTimer: number | undefined;
  let mediaSessionReady = false;
  /** MediaSession 封面缓存：封面原地址 → data URL 版本，避免重复下载与编码。 */
  const artworkCache = new Map<string, SessionArtwork>();
  /** 每次更新 metadata 递增；异步封面回来时用来丢弃过期的结果。 */
  let artworkToken = 0;
  /**
   * 房间期间暂停个人现场落盘。
   *
   * 一起听会把房间队列铺到播放器上，若照常写 localStorage，用户自己的队列与进度
   * 就被房间内容顶掉了——退出房间后再也找不回来。
   */
  let persistencePaused = false;
  /**
   * 房间的「播完」钩子：非空时自然播完交给它，本机不再自己 `next()`。
   *
   * 房间里「下一首放什么」由服务端权威决定（顺序/循环/单曲/随机都在房间的 mode 里），
   * 本机自行切歌只会和房间状态打架。
   *
   * **非空 = 房间真的接管了本机播放**，可以用来挡住电台续播。
   */
  let roomEndedHook: ((endedKey: string) => void) | null = null;
  /**
   * 一起听会员共享：房间把「用对方会员解析出来的地址」从这里递进来。
   *
   * 用回调而不是把地址塞进播放器状态：地址的生命周期归房间管（它知道什么时候失效），
   * 播放器只在每次起播时问一句「这首有共享地址吗」。
   */
  let sharedSourceProvider: SharedSourceProvider | null = null;
  /** 共享地址播放失败时的回落地址（本机账号解析出来的那条）。 */
  let sharedFallback: string | null = null;

  /** 非空 = 这份队列是电台流，快见底时会自动续歌，且不循环回旧歌。 */
  const radio = ref<RadioState | null>(null);
  /** 上次发起续播的时刻；成功清零，失败留作冷却。 */
  let radioRetryAt = 0;
  /** 续播提示的节流：timeupdate 每 250ms 一拍，别把 toast 刷屏。 */
  let radioErrorAt = 0;
  /** 正在进行的续播；点「下一首」时若在途就复用它，别重复发也别直接停。 */
  let radioInFlight: Promise<number> | null = null;
  /** 已经播到队尾、正在等续播：补歌回来后要自动接着播，否则会停在最后一首。 */
  let radioTailStopped = false;

  const queue = ref<UnifiedTrack[]>([]);
  const index = ref(-1);
  const playing = ref(false);
  /**
   * 用户的播放意图（按没按过暂停），只由用户动作改写，内部流程不碰。
   *
   * 和 `playing` 分开是因为 `playing` 是混合状态：`start()` 切歌、
   * `attachRemote` 都会临时置 false。于是「用户按了暂停」和「内部正在
   * 切歌」在它上面长得一样，而多设备场景需要区分这两者。
   */
  const intendsToPlay = ref(false);
  const loading = ref(false);
  const error = ref('');
  const currentTime = ref(0);
  const duration = ref(0);

  /* ---------------- 输出路由 ---------------- */

  /**
   * 当前声音从哪出来。
   *
   * 非空表示「设备接管」：本机不再驱动 audio 元素，而是把
   * 播放/暂停/进度/切歌全部转给远端设备。控制条、队列、模式
   * 仍然是同一套，用户感觉不到差别——这正是 DLNA 投屏软件的做法。
   */
  const remote = ref<RemoteOutput | null>(null);

  /** 远端状态轮询定时器。 */
  let remoteTimer: number | undefined;
  /** 连续读不到设备状态时累计的次数，超阈值就认为设备掉了。 */
  let remoteFailures = 0;
  /** 正在为远端设备推下一首：挡住轮询在推歌期间重复触发。 */
  let advancing = false;
  /**
   * 「播完」只处理一次的凭证。
   *
   * 用「第几次推送」而不是曲目 key 来记：单曲循环会把**同一首**再推一遍，
   * 按 key 记的话第二次放完就会被当成「已经处理过」，于是又停在那里不动。
   *
   * 设备播完后状态会一直是 STOPPED，轮询每 1.5 秒还会再来一次；不记这一笔，
   * 队尾那一首会被反复处理，电视上会弹一串失败提示。
   */
  let remotePlaybackToken = 0;
  let remoteEndedToken = -1;
  const REMOTE_POLL_MS = 1500;
  const REMOTE_MAX_FAILURES = 5;

  /**
   * 最近一次从设备拿到的位置，以及拿到它的时刻。
   *
   * 轮询间隔是 1.5 秒，网络慢的时候还会更久。位置因此是离散的，
   * 而歌词逐字进度需要连续的值，所以记下「采样点」，由
   * `preciseTime()` 按墙钟外推。
   *
   * `remoteSampleAt` 为 0 表示还没有过采样（刚接管、或已退出投放）。
   */
  let remoteSamplePosition = 0;
  let remoteSampleAt = 0;

  /**
   * 当前这首「已知播到过的最远位置」。
   *
   * 换协议投放时用来兜底：`detachRemote` 把位置回写到本机 `<audio>`，
   * 但那时它常常只有 `HAVE_METADATA`（`readyState = 1`），赋值不保证
   * 生效——可能被忽略，也可能抛异常被 `catch` 掉。一旦没写进去，
   * 紧接着 `attachRemote` 读到的就是冻结的旧值，于是「换协议回到开头」。
   *
   * 所以除了写 audio，还在这里记一份。交接时如果算出来的位置明显
   * 小于它（差值超过 `HANDOFF_SLACK`），说明 audio 回写失败了，
   * 用这个下限兜底。
   *
   * 只增不减，切歌时清零——否则上一首的进度会污染下一首。
   */
  let furthestPosition = 0;
  /** 兜底判定的容差（秒）：小于这个差值的回落当作正常抖动，不纠正。 */
  const HANDOFF_SLACK = 3;

  /**
   * 实测的采样间隔（毫秒），给外推上限用。
   *
   * 不写死常量是因为三种协议的轮询周期不一样。取相邻两次采样的时间差
   * 做平滑（指数平均），单次抖动不至于把窗口一下子拉宽或收窄。
   */
  let remoteSampleGapMs = 0;

  /**
   * 推下一首失败的连续次数。
   *
   * 为什么要允许重试：`remoteEndedToken` 是在**推之前**记下的，而
   * `remotePlaybackToken` 只在推成功后自增。中间那次 `start()` 如果失败
   * （地址解析超时、设备拒收、CDN 返回 404），两个 token 就永远相等，
   * 播完判定被永久锁死——设备停在最后一帧，之后再也不切歌。
   * 用户看到的就是「有时候播完不动了」，而且重启投放才好。
   *
   * 但也不能无限重试：真的没歌可放时会每 1.5 秒弹一次失败提示。
   */
  let remoteAdvanceFailures = 0;
  const REMOTE_ADVANCE_RETRIES = 3;

  /**
   * `remoteAdvanceFailures` 属于哪一次推送。
   *
   * 计数必须跟着「第几次推送」走，否则它在耗尽后永远不归零：用户手动切一首
   * 成功之后，下一次播完又会被这个陈旧计数挡住，等于再也自动切不了歌。
   * 推送成功会让 `remotePlaybackToken` 自增，这里跟着重置。
   */
  let remoteAdvanceToken = -1;

  /**
   * `advancing` 的保险丝。
   *
   * `next()` / `start()` 里有一次网络往返（解析播放地址）。这一步如果
   * 因为网络问题挂住不返回，`advancing` 会一直是 true，而播完判定要求
   * `!advancing`——于是这一首之后**永远**不切歌，且没有任何提示。
   */
  let advancingWatchdog: number | undefined;
  const REMOTE_ADVANCE_TIMEOUT_MS = 20000;

  /**
   * 音量/静音的「意图保护」现场。判定逻辑在 `player/volumeIntent.ts`。
   *
   * 设备侧 `SetVolume` 是异步生效的，而轮询每 1.5 秒读一次 `GetVolume`。
   * 两者一撞，用户拖到 30、轮询读到还没生效的 80，滑杆就弹回去了。
   * 保护期就是挡住这一种情况；遥控器改的音量会以 `'external'` 判定
   * 立即同步过来。
   */
  let volumeIntent = emptyIntent<number>();
  let muteIntent = emptyIntent<boolean>();
  const REMOTE_VOLUME_INTENT_MS = 3000;

  /**
   * 进入远端接管前的**本机**音量，退出投放时要还原回去。
   *
   * 为什么要单独记：远端接管期间 `volume` 这个 ref 会被设备侧的音量
   * 覆盖（遥控器调电视、轮询读回、用户拖控制条滑杆都会改它）。
   * 退出投放后如果什么都不做，控制条就停在「投放中调出来的那个数字」上，
   * 而本机 `<audio>` 还是投送前的音量——用户看到 20、实际听到 80。
   *
   * `null` 表示当前不在接管中，没有需要还原的值。
   */
  let volumeBeforeRemote: number | null = null;
  let mutedBeforeRemote: boolean | null = null;

  /** 是否处于「远端接管」模式。 */
  const isRemote = computed(() => remote.value !== null);

  const volume = ref(typeof persisted.volume === 'number' ? persisted.volume : 0.8);
  const muted = ref(persisted.muted === true);
  const quality = ref<Quality>(isQuality(persisted.quality) ? persisted.quality : 'high');
  const actualQuality = ref<Quality | null>(null);
  const trial = ref(false);
  const repeat = ref<RepeatMode>(persisted.repeat ?? 'all');
  const shuffle = ref(persisted.shuffle ?? false);
  const preferredPlatform = ref<Platform | null>(persisted.preferredPlatform ?? null);
  const proxyOnly = ref<Platform[]>(persisted.proxyOnly ?? []);
  const routeMode = ref<Partial<Record<Platform, RouteMode>>>(persisted.routeMode ?? {});
  /** 各平台借别人会员的偏好（账号级共享，不是一起听房间里的那套）。 */
  const vipShareModes = ref<Partial<Record<Platform, VipShareMode>>>(
    persisted.vipShareModes ?? {},
  );
  const lyric = ref<LyricResult>({ lrc: '', trans: '', roma: '' });
  const lyricLoading = ref(false);
  /** 歌词请求令牌：切歌/清空后再回来的旧响应直接丢弃。 */
  let lyricToken = 0;
  const usingDirect = ref(false);
  /** 当前这一首用的是不是一起听里对方提供的会员地址。 */
  const usingShared = ref(false);
  /**
   * 当前这一首用的是谁分享的会员（账号级共享）。
   * `null` = 用自己的账号；房间里的共享走 `usingShared`，两套互不混用。
   */
  const sharedBy = ref<{ userId: string; name: string } | null>(null);
  /** 当前这一首的本地缓存状态：只有整首缓存才算命中，否则是纯拉流。 */
  const audioCache = ref<'full' | null>(null);
  /**
   * 当前队列来源的本地歌单 id（null = 不是从本地歌单起播的）。
   * 侧栏据此在对应歌单封面上标「正在播放」。只在换队列 / 起播时改写，
   * 队列内切歌（next/prev/playAt）不会动它。
   */
  const sourcePlaylistId = ref<string | null>(
    typeof persisted.sourcePlaylistId === 'string' ? persisted.sourcePlaylistId : null,
  );

  /**
   * loading 的保险丝：不管哪个分支把它点亮，10s 内没等到 playing / pause / error
   * 就强制收掉。跨窗口镜像也直接写这个 ref，所以兜底放在 watch 里最稳妥。
   */
  let loadingWatchdog: number | undefined;
  watch(
    loading,
    (active) => {
      if (loadingWatchdog !== undefined) {
        window.clearTimeout(loadingWatchdog);
        loadingWatchdog = undefined;
      }
      if (!active) return;
      loadingWatchdog = window.setTimeout(() => {
        loadingWatchdog = undefined;
        loading.value = false;
      }, LOADING_WATCHDOG_MS);
    },
    { flush: 'sync' },
  );

  const current = computed<UnifiedTrack | null>(() => queue.value[index.value] ?? null);
  const activeSource = computed<TrackSource | null>(() =>
    current.value ? pickSource(current.value, preferredPlatform.value) : null,
  );
  const progress = computed(() => (duration.value > 0 ? currentTime.value / duration.value : 0));
  const mode = computed<PlayMode>(() => {
    if (shuffle.value) return 'shuffle';
    if (repeat.value === 'one') return 'one';
    if (repeat.value === 'all') return 'all';
    return 'order';
  });

  const qualityNotice = computed(() => {
    const wanted = quality.value;
    const actual = actualQuality.value;
    if (!actual || actual === wanted) return '';

    const platform = activeSource.value?.platform;
    const wantedLabel = qualityLabel(wanted, platform);
    const actualLabel = qualityLabel(actual, platform);
    const available = current.value?.qualities;

    if (available && !available.includes(wanted)) {
      return `这首歌没有「${wantedLabel}」，已用「${actualLabel}」播放`;
    }
    if (PREMIUM_QUALITIES.includes(wanted)) {
      return `「${wantedLabel}」需要对应等级的会员，当前账号没有这一档，已用「${actualLabel}」播放`;
    }
    if (current.value?.vip) {
      return `「${wantedLabel}」需要会员或购买后才能播放，已用「${actualLabel}」播放`;
    }
    return `平台没有提供「${wantedLabel}」，已用「${actualLabel}」播放`;
  });

  // 恢复上次的现场：摆好队列与进度，但不自动出声。
  if (Array.isArray(persisted.queue) && persisted.queue.length > 0) {
    queue.value = persisted.queue;
    index.value =
      typeof persisted.index === 'number' &&
      persisted.index >= 0 &&
      persisted.index < persisted.queue.length
        ? persisted.index
        : 0;
    currentTime.value =
      typeof persisted.position === 'number' && persisted.position > 0 ? persisted.position : 0;
    pendingSeek = currentTime.value;
    const restored = queue.value[index.value];
    if (restored) {
      duration.value = restored.durationMs / 1000;
      /*
       * 恢复现场时不会起播，`start()` 里的歌词加载也就不会发生，
       * 所以这里主动拉一次，冷启动打开全屏播放 / 桌面歌词就能直接显示。
       *
       * **必须等会话就绪再拉。**
       *
       * 这里是 store 的 setup，发生在组件首次实例化期间，而
       * `router.beforeEach` 里的 `auth.initialize()`（`/api/auth/me`）
       * 通常还没完成。BFF 的会话 Cookie 由主进程维护，`apiRequest`
       * 依赖 `credentials: 'same-origin'`——会话没就绪时这个请求直接
       * 401，`loadLyric` 的 catch 把 `lyric` 清空，之后**没有任何重试**。
       *
       * 用户看到的就是：冷启动进全屏播放页 → 「这首歌没有歌词」，
       * 按一下播放，`start()` 里又调了一次 `loadLyric`（那时会话早已
       * 就绪）→ 歌词立刻出来。
       *
       * 用 `whenAuthReady()` 把这次加载推到会话就绪之后，冷启动的
       * 首次打开就能直接看到歌词。
       */
      whenAuthReady(() => loadLyric(activeSource.value));
    }
  }

  // 电台现场跟着队列一起回来：队列里的歌还在，快放完时就能接着自动续。
  if (persisted.radio?.platform && Array.isArray(persisted.queue) && persisted.queue.length > 0) {
    radio.value = {
      platform: persisted.radio.platform,
      session: persisted.radio.session ?? '',
      loading: false,
      // 旧版本可能往 localStorage 里存过 hasMore: false；电台是否激活只看它是否存在，
      // 刷新后一律按「还能续」恢复，别让历史数据把电台钉死。
      hasMore: true,
    };
  }

  function persist(): void {
    // 房间里播放器装的是房间队列：写下去等于把用户的个人现场覆盖掉。
    if (persistencePaused) return;
    const capped = capQueue(queue.value, index.value);
    const state: PersistedPlayerState = {
      volume: volume.value,
      muted: muted.value,
      quality: quality.value,
      repeat: repeat.value,
      shuffle: shuffle.value,
      preferredPlatform: preferredPlatform.value,
      proxyOnly: proxyOnly.value,
      routeMode: routeMode.value,
      vipShareModes: vipShareModes.value,
      queue: capped.queue,
      index: capped.index,
      position: currentTime.value,
      sourcePlaylistId: sourcePlaylistId.value,
      radio: radio.value
        ? {
            platform: radio.value.platform,
            session: radio.value.session,
            hasMore: radio.value.hasMore,
          }
        : undefined,
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...state, queue: undefined }));
      } catch {
        // 存储不可用时不影响播放。
      }
    }
  }

  function persistSoon(): void {
    if (persistTimer !== undefined) return;
    persistTimer = window.setTimeout(() => {
      persistTimer = undefined;
      persist();
    }, 2000);
  }

  /** 窗口卸载前把节流挂起的写入立刻做完，避免最后两秒进度丢失。 */
  function flushPersist(): void {
    if (persistTimer !== undefined) {
      window.clearTimeout(persistTimer);
      persistTimer = undefined;
    }
    persist();
  }
  window.addEventListener('pagehide', flushPersist);
  window.addEventListener('beforeunload', flushPersist);
  document.addEventListener('visibilitychange', () => {
    // 收进托盘 / 切走窗口时也会触发，顺手存一次。
    if (document.visibilityState === 'hidden') flushPersist();
  });

  function rememberProxyOnly(platform: Platform): void {
    if (proxyOnly.value.includes(platform)) return;
    proxyOnly.value = [...proxyOnly.value, platform];
    persist();
  }

  function setRouteMode(platform: Platform, next: RouteMode): void {
    routeMode.value = { ...routeMode.value, [platform]: next };
    if (next !== 'proxy') {
      proxyOnly.value = proxyOnly.value.filter((item) => item !== platform);
    }
    persist();
  }

  /** 某平台当前借会员的偏好；没设置过按 `auto`。 */
  function vipShareModeOf(platform: Platform): VipShareMode {
    const mode = vipShareModes.value[platform];
    return mode === 'shared' || mode === 'own' ? mode : 'auto';
  }

  /** 设置某平台借会员的偏好（设置页 / 账户中心调用）；下一首起播时生效。 */
  function setVipShareMode(platform: Platform, mode: VipShareMode): void {
    if (vipShareModeOf(platform) === mode) return;
    vipShareModes.value = { ...vipShareModes.value, [platform]: mode };
    persist();
  }

  function setupMediaSession(): void {
    if (!('mediaSession' in navigator) || mediaSessionReady) return;
    mediaSessionReady = true;

    const session = navigator.mediaSession;
    const bind = (action: MediaSessionAction, handler: MediaSessionActionHandler): void => {
      try {
        session.setActionHandler(action, handler);
      } catch {
        // 个别平台只支持部分动作。
      }
    };

    bind('play', () => play());
    bind('pause', () => pause());
    bind('stop', () => {
      pause();
      seek(0);
    });
    bind('previoustrack', () => void prev());
    bind('nexttrack', () => void next());
    bind('seekbackward', (details) => seek(currentTime.value - (details.seekOffset ?? 10)));
    bind('seekforward', (details) => seek(currentTime.value + (details.seekOffset ?? 10)));
    bind('seekto', (details) => {
      if (typeof details.seekTime === 'number') seek(details.seekTime);
    });
  }

  function updatePositionState(): void {
    if (!('mediaSession' in navigator)) return;
    const session = navigator.mediaSession;
    if (typeof session.setPositionState !== 'function') return;
    if (!Number.isFinite(duration.value) || duration.value <= 0) return;

    const position = Math.min(Math.max(currentTime.value, 0), duration.value);
    try {
      session.setPositionState({
        duration: duration.value,
        playbackRate: audio?.playbackRate ?? 1,
        position,
      });
    } catch {
      // 某些状态组合会被浏览器拒绝，忽略即可。
    }
  }

  interface SessionArtwork {
    src: string;
    type: string;
    sizes: string;
  }

  const MAX_ARTWORK_CACHE = 8;

  function blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error ?? new Error('read failed'));
      reader.readAsDataURL(blob);
    });
  }

  /**
   * 把封面转成 data URL 再交给 MediaSession。
   *
   * 系统媒体面板（macOS 控制中心 / Now Playing）的封面由浏览器进程自己拉取，
   * 走不到页面注册的 `sakura://` 自定义协议，直接用 `/media/cover` 相对地址会拿不到图；
   * 在渲染层先取好、编码成 data URL 就能稳定显示。
   */
  async function loadSessionArtwork(url: string): Promise<SessionArtwork | null> {
    const cached = artworkCache.get(url);
    if (cached) return cached;
    try {
      const response = await fetch(cachedImage(url));
      if (!response.ok) return null;
      const blob = await response.blob();
      if (!blob.type.startsWith('image/')) return null;
      const bitmap = await createImageBitmap(blob).catch(() => null);
      const sizes = bitmap ? `${bitmap.width}x${bitmap.height}` : '512x512';
      bitmap?.close();
      const artwork: SessionArtwork = {
        src: await blobToDataUrl(blob),
        type: blob.type,
        sizes,
      };
      if (artworkCache.size >= MAX_ARTWORK_CACHE) {
        const oldest = artworkCache.keys().next().value;
        if (oldest !== undefined) artworkCache.delete(oldest);
      }
      artworkCache.set(url, artwork);
      return artwork;
    } catch {
      return null;
    }
  }

  function updateMediaSession(track: UnifiedTrack | null): void {
    if (!('mediaSession' in navigator)) return;
    setupMediaSession();
    const token = ++artworkToken;
    if (!track) {
      navigator.mediaSession.metadata = null;
      return;
    }
    const info = {
      title: track.title,
      artist: track.artists.map((item) => item.name).join(' / '),
      album: track.album.name,
    };
    navigator.mediaSession.metadata = new MediaMetadata(info);
    updatePositionState();

    const cover = track.album.cover;
    if (!cover) return;
    void loadSessionArtwork(cover).then((artwork) => {
      // 加载期间已经切歌或停止：丢弃过期结果，避免旧封面盖到新歌上。
      if (!artwork || token !== artworkToken) return;
      navigator.mediaSession.metadata = new MediaMetadata({
        ...info,
        artwork: [{ src: artwork.src, sizes: artwork.sizes, type: artwork.type }],
      });
      updatePositionState();
    });
  }

  function ensureAudio(): HTMLAudioElement {
    if (audio) return audio;

    const element = new Audio();
    element.preload = 'metadata';
    element.volume = volume.value;
    element.muted = muted.value;

    element.addEventListener('timeupdate', () => {
      // 电台续播按「队列还剩几首」判断，与音频进度无关，解析新地址期间也照常检查。
      maybeRefill();
      if (resolvingSource) return;
      /*
       * 远端接管时，进度以设备为准，本机 audio 的位置一律不采信。
       *
       * 投送后本机 `<audio>` 是静音暂停的，它的 `currentTime` 停在投送那一刻，
       * 而 `applyRemoteStatus` 每秒把设备位置写进 `currentTime`。
       * 两个来源互相覆盖，进度条就在两个值之间来回跳——用户说的「蹦迪」。
       *
       * 同理 `playing` 也不能被本机 audio 的状态带偏。
       */
      if (remote.value) return;
      // playing 事件在某些缓冲恢复路径上可能不来；进度在走就说明确实在播。
      if (!element.paused && !playing.value) playing.value = true;
      currentTime.value = element.currentTime;
      persistSoon();
      updatePositionState();
    });
    element.addEventListener('loadedmetadata', () => {
      duration.value = Number.isFinite(element.duration) ? element.duration : 0;
      updatePositionState();
    });
    element.addEventListener('durationchange', () => {
      if (Number.isFinite(element.duration) && element.duration > 0) duration.value = element.duration;
    });
    element.addEventListener('pause', () => {
      playing.value = false;
      // 切歌时主动 pause 旧音频不算用户暂停，解析期间要继续保持加载态。
      if (!resolvingSource) loading.value = false;
    });
    element.addEventListener('waiting', () => {
      loading.value = true;
    });
    element.addEventListener('playing', () => {
      // 真正出声才置 playing：缓冲期间别让播放键显示成「暂停」。
      playing.value = true;
      loading.value = false;
    });
    element.addEventListener('ended', () => {
      /*
       * 房间里「播完往哪走」由服务端定（房间的 mode）：本机只上报，不自己切歌。
       * 用 0ms 定时器挪出 audio 事件栈——上报是请求，不该在事件回调里同步跑。
       *
       * 上报的必须是**本机刚播完的这一首**（`current` 此刻还没变）：房间可能已经
       * 先一步切到下一首了，若拿去和房间的当前曲目比对，就会把新切到的那首也报成
       * 「播完」，服务端随即多跳一首——借对方会员时地址要先请求，本机总是慢半拍，
       * 这个多跳几乎每首都会撞上。
       */
      if (roomEndedHook) {
        playing.value = false;
        const endedKey = current.value?.key ?? null;
        if (endedKey) {
          const hook = roomEndedHook;
          window.setTimeout(() => hook(endedKey), 0);
        }
        return;
      }
      if (repeat.value === 'one') {
        element.currentTime = 0;
        void element.play();
        return;
      }
      /*
       * 上游续传被 200 全量 / 416 / 错误体打断时，浏览器会在数据真正播完前
       * 误报 ended。时长可信且明显没走完就别切歌，停住并提示，避免莫名跳下一首。
       */
      if (
        Number.isFinite(element.duration) &&
        element.duration > 0 &&
        element.currentTime + 1.5 < element.duration
      ) {
        playing.value = false;
        loading.value = false;
        toast.error('音频未完整加载，已停止播放');
        return;
      }
      void next(true);
    });
    element.addEventListener('error', () => {
      loading.value = false;
      playing.value = false;
      if (!element.src) return;

      // 共享地址放不出来（对方撤销授权、地址过期等）：一个字节都没出来时退回本机解析。
      if (usingShared.value && sharedFallback && element.readyState === 0) {
        const fallback = sharedFallback;
        sharedFallback = null;
        usingShared.value = false;
        loading.value = true;
        error.value = '';
        element.src = fallback;
        element.load();
        settleLoading(element.play());
        toast.info('共享的会员地址不可用，已改用本机账号播放');
        return;
      }

      // 直连被 CDN 拒绝：一个字节都没出来时回退到网关代理，并记住该平台。
      if (usingDirect.value && directFallback && element.readyState === 0) {
        const fallback = directFallback;
        directFallback = null;
        usingDirect.value = false;
        const platform = activeSource.value?.platform;
        if (platform) rememberProxyOnly(platform);
        loading.value = true;
        error.value = '';
        element.src = fallback;
        element.load();
        settleLoading(element.play());
        toast.info('该平台无法直连，已自动切换为网关中转');
        return;
      }

      error.value =
        usingDirect.value && !directFallback
          ? '直连失败：当前取流方式是「直连」，可改为「智能」或「中转」'
          : '音频加载失败，请稍后重试或切换音源';
      toast.error(error.value);
    });

    audio = element;
    return element;
  }

  /**
   * 沉浸式歌词页要取频谱时调用：把 audio 接进 Web Audio 图并返回 AnalyserNode。
   *
   * 播放地址全是主进程登记过的同源 `/media/...`（含封面代理），所以
   * `createMediaElementSource` 不会踩跨域静音的坑。接线只发生一次
   * （同一元素重复 createMediaElementSource 会抛），之后复用同一个 analyser。
   * 返回 null 表示环境不支持，调用方用模拟节拍兜底。
   */
  function attachAnalyser(): AnalyserNode | null {
    const element = ensureAudio();
    if (analyser) {
      // 浏览器自动播放策略可能把 context 挂起：每次取用都顺手恢复一次。
      if (audioCtx && audioCtx.state === 'suspended') void audioCtx.resume();
      return analyser;
    }
    try {
      const context = new AudioContext();
      const source = context.createMediaElementSource(element);
      const node = context.createAnalyser();
      node.fftSize = 512;
      node.smoothingTimeConstant = 0.82;
      source.connect(node);
      node.connect(context.destination);
      audioCtx = context;
      analyser = node;
      if (context.state === 'suspended') void context.resume();
      return node;
    } catch {
      return null;
    }
  }

  /**
   * 逐帧级的播放位置。`currentTime` 只靠 timeupdate 刷新（约 4Hz），
   * 沉浸式歌词的行内扫光按它走会一格一格跳，这里直接读元素时钟。
   */
  function preciseTime(): number {
    /*
     * 远端接管时本机 audio 是暂停的，读它的时钟会一直停在旧值。
     *
     * 但也不能直接返回 `currentTime`：那是轮询写回来的，1.5 秒才跳一次。
     * 歌词逐字扫光按它走，就变成每一跳之间完全静止——投放时歌词
     * 「一卡一卡」正是这个原因。
     *
     * 所以按最近一次采样的时刻做外推：播放中就用墙钟往前推，
     * 暂停时停在采样值上。这样逐字进度是连续的，每次轮询回来再校准。
     */
    if (remote.value) {
      const sampled = remoteSampleAt;
      const base = remoteSamplePosition;
      // 还没采过样，或已暂停：位置就停在轮询写回的值上。
      if (sampled === 0 || !playing.value) return currentTime.value;

      const advanced = base + (Date.now() - sampled) / 1000;

      /*
       * 外推上限。
       *
       * 网络卡住时轮询可能迟迟不回来，光按墙钟推会越跑越远——歌词唱到
       * 后面去，等采样回来又猛退一截。所以要有上限。
       *
       * 上限取「实测的采样间隔」而不是写死的常量：采样间隔由
       * `applyRemoteStatus` 每次更新时实测，乘 1.5 倍留余量，
       * 夹在 1 秒到 4 秒之间防止异常值把窗口拉得太大。
       */
      const observed = remoteSampleGapMs > 0 ? remoteSampleGapMs : 1500;
      const window = Math.min(4000, Math.max(1000, observed * 1.5));

      let limit = base + window / 1000;
      // 不能超过总时长：最后一句唱完不该继续往前爬。
      if (duration.value > 0) limit = Math.min(limit, duration.value);
      return Math.max(base, Math.min(advanced, limit));
    }
    return audio ? audio.currentTime : currentTime.value;
  }

  function revertToLoaded(): void {
    /*
     * 远端接管时不能用本机 audio 的位置回滚：它停在旧值上，
     * 会把界面拽回上一次本机播放的地方。远端模式下位置以轮询为准。
     */
    if (remote.value) return;

    const element = ensureAudio();
    const at = loadedKey ? queue.value.findIndex((item) => item.key === loadedKey) : -1;
    if (at >= 0) {
      index.value = at;
      currentTime.value = element.currentTime;
      duration.value = Number.isFinite(element.duration) ? element.duration : 0;
      playing.value = !element.paused;
      return;
    }

    element.pause();
    element.removeAttribute('src');
    element.load();
    playing.value = false;
    currentTime.value = 0;
    duration.value = 0;
  }

  /**
   * 歌词内存缓存，按 `platform:id`。
   *
   * 歌词是**完全静态**的内容：同一首歌的歌词永远一样，只有译文可能
   * 按需加载。用户反复切歌、上下首来回听同一段时，每次都重新请求
   * 纯属浪费——而歌词接口正是「慢」的那个环节。
   *
   * 上限 200 条（约 1MB）：足够覆盖一整个歌单的来回切，又不会
   * 无限涨。超了直接清空而不是 LRU——实现简单，且用户感知不到
   * （清空后下次重新拉，和现在没缓存一样）。
   */
  const lyricCache = new Map<string, LyricResult>();
  const LYRIC_CACHE_LIMIT = 200;

  /**
   * 等会话就绪后再执行 `task`。
   *
   * ## 为什么需要它
   *
   * 冷启动的时序是：
   *
   *     app.mount() → 组件 setup → usePlayerStore() → loadLyric()
   *     router.beforeEach → await auth.initialize() → /api/auth/me
   *
   * 也就是**歌词请求发在会话就绪之前**。`apiRequest` 靠
   * `credentials: 'same-origin'` 带 Cookie，而那个 Cookie 由主进程维护、
   * 此时可能还没建立——请求 401，`loadLyric` 的 catch 清空歌词，
   * 且没有重试。
   *
   * 用户看到的就是「冷启动打开全屏播放页显示没有歌词，按一下播放
   * 歌词就出来了」（`start()` 里那次调用发生在会话就绪之后）。
   *
   * ## 为什么不用 `auth.initialize()` 的 Promise
   *
   * `initialize()` 是幂等的、会缓存 `initPromise`，但它只有在
   * `router.beforeEach` 里才被首次调用。这里若主动调一次，等于把
   * 路由守卫的职责提前到 store 里，且会在「未配置服务器」时也跑一遍
   * 完整流程——不值得。
   *
   * 改用「轮询 `auth.ready`」：`ready` 是一个 ref，`initialize()`
   * 结束时置 true。用 `watch` 监听它最省事，且不依赖谁先谁后。
   */
  function whenAuthReady(task: () => void): void {
    const auth = useAuthStore();
    if (auth.ready) {
      task();
      return;
    }
    /*
     * `once: true` + `flush: 'post'`：只需触发一次，且等 DOM 更新完。
     *
     * 不设 `once` 的话，`ready` 从 false→true 只变一次，理论上也只
     * 触发一次；但显式写 `once` 更稳——万一以后有代码把它改回 false
     * 再改回来（比如登出），也不会重复拉歌词。
     */
    const stop = watch(
      () => auth.ready,
      (ready) => {
        if (!ready) return;
        stop();
        task();
      },
      { once: true, flush: 'post' },
    );
  }

  async function loadLyric(source: TrackSource | null): Promise<void> {
    if (!source) return;
    const token = ++lyricToken;
    const key = `${source.platform}:${source.id}`;

    /*
     * 命中缓存就**同步**填进去。
     *
     * 不用 await 一个 resolved promise：切歌时界面在同一个 tick 内
     * 就能拿到歌词，连骨架屏都不会闪。
     */
    const cached = lyricCache.get(key);
    if (cached) {
      lyric.value = cached;
      lyricLoading.value = false;
      return;
    }

    lyricLoading.value = true;
    /*
     * **先留着上一首的歌词，等新的到了再换。**
     *
     * 之前这里立刻 `lyric.value = { lrc: '', trans: '', roma: '' }`。
     * 现在歌词和地址解析并行了，清空发生在起播**之前**，于是切歌瞬间
     * 会看到歌词区先空一下、再刷出新内容——比原来的「晚一点出现」
     * 更像卡顿。
     *
     * 保留旧内容由 `lyricLoading` 驱动界面做淡出/骨架屏，视觉上更连续。
     * 真正的失败兜底在下面 catch 里：接口挂了才清空。
     */
    try {
      const result = await musicApi.lyric(source.platform, source.id);
      /*
       * 期间又切了歌/清了队列：旧响应不能覆盖当前歌词。
       *
       * 但**缓存照样要写**——内容是对的，只是不该显示。下次切回
       * 这首歌就能直接命中。
       */
      if (lyricCache.size >= LYRIC_CACHE_LIMIT) lyricCache.clear();
      lyricCache.set(key, result);
      if (token === lyricToken) lyric.value = result;
    } catch {
      /*
       * **失败要重试一次，不能就此认定「这首歌没有歌词」。**
       *
       * 歌词接口失败的原因大多和歌本身无关：会话 Cookie 还没就绪、
       * BFF 刚起、上游平台瞬时超时。一次失败就清空并放弃，用户看到的
       * 就是「这首歌没有歌词」——而那首歌明明有歌词。
       *
       * 这正是「冷启动进全屏播放页没歌词、按一下播放就出来了」的另一半
       * 原因：`start()` 里会再调一次 `loadLyric`，那次成功了。与其指望
       * 用户去按播放，不如自己补一次。
       *
       * 延迟 600ms：给「会话刚建立」「网络抖动」这类瞬时故障留出恢复
       * 窗口，又不至于让用户明显感到停顿。
       *
       * **不在这里 `return`**：提前退出会让 `finally` 里的
       * `lyricLoading` 复位被 `token` 判断挡掉（那时 token 已经变了），
       * 于是骨架屏一直挂着。让流程自然走完 `finally` 更稳。
       */
      if (token === lyricToken) {
        lyricLoading.value = true;
        await new Promise((r) => setTimeout(r, 600));
        if (token === lyricToken) {
          try {
            const retried = await musicApi.lyric(source.platform, source.id);
            if (lyricCache.size >= LYRIC_CACHE_LIMIT) lyricCache.clear();
            lyricCache.set(key, retried);
            if (token === lyricToken) lyric.value = retried;
          } catch {
            // 两次都失败才认为是真的没有歌词（或接口持续不可用）。
            if (token === lyricToken) lyric.value = { lrc: '', trans: '', roma: '' };
          }
        }
      }
    } finally {
      if (token === lyricToken) lyricLoading.value = false;
    }
  }

  /**
   * 已补全过的单曲详情，按 `platform:id` 缓存。
   *
   * 「一起听」的房间快照每次变化都会把队列整个重建一遍，补全会被反复问到；有了缓存
   * 才不会为同一首歌反复发请求。
   */
  const metadataCache = new Map<string, UnifiedTrack>();

  /**
   * 补全歌手 / 专辑的跳转坐标（`id` + `platform`），以及**音质档位清单与各档体积**。
   *
   * 房间里的曲目是服务端清洗过的摘要，只留下歌手名与专辑名；照它重建出来的曲目没有
   * 坐标，全屏播放页里的歌手与专辑就退化成不可点的纯文字，音质面板也拿不到 `qualitySizes`
   * （收藏、历史里按文本存的歌一样）。网易云的搜索/歌单结果还只带基础档，高级档与体积
   * 都要单曲详情才知道（`qualitiesComplete: false` 就是它的信号）。
   *
   * 这里在播放时按需拉一次单曲详情，只补不覆盖，失败也不影响播放。
   */
  async function enrichMetadata(track: UnifiedTrack): Promise<void> {
    const source = track.sources[0];
    if (!source) return;
    const needArtists = track.artists.some((item) => !item.id || !item.platform);
    const needAlbum = !track.album.id || !track.album.platform;
    const needQualities = track.qualitiesComplete !== true;
    if (!needArtists && !needAlbum && !needQualities) return;

    const cacheKey = `${source.platform}:${source.id}`;
    let detail = metadataCache.get(cacheKey);
    if (!detail) {
      try {
        detail = (await musicApi.track(source.platform, source.id)).track;
        if (metadataCache.size > 200) metadataCache.clear();
        metadataCache.set(cacheKey, detail);
      } catch {
        return; // 补全失败无关紧要，静默忽略
      }
    }

    /*
     * 期间可能切了歌、或房间快照重建了队列：先认当前下标（同一首歌在队列里可能出现
     * 多次，按 key 找会补到前面那条、界面上这条依然不可点），下标对不上再按 key 找。
     */
    const atPosition = queue.value[index.value];
    const target =
      atPosition?.key === track.key
        ? atPosition
        : queue.value.find((item) => item.key === track.key);
    if (!target) return;
    /*
     * 详情里的坐标按理自带 platform；偶尔上游只给 id 时，用取流用的那个平台兜底
     * （歌手/专辑 ID 本来就是该平台体系内的），否则仍是「有 id 却拼不出跳转」。
     */
    if (needArtists && detail.artists.some((item) => item.id)) {
      target.artists = detail.artists.map((item) => ({
        ...item,
        platform: item.platform ?? source.platform,
      }));
    }
    if (needAlbum && detail.album.id) {
      target.album = {
        ...target.album,
        id: detail.album.id,
        platform: detail.album.platform ?? source.platform,
      };
    }
    /*
     * 档位与体积同源：面板里「xxM · 规格」那行读的就是 qualitySizes。
     * 详情没给体积时留下列表里已有的那份，别把「知道」抹成「不知道」。
     */
    if (needQualities && detail.qualities) {
      target.qualities = detail.qualities;
      target.qualitySizes = detail.qualitySizes ?? target.qualitySizes;
      // 标成完整，免得后面每次队列重建都再补一遍。
      target.qualitiesComplete = true;
    }
  }

  /*
   * 房间/跟随会整队重建（成员或队列一变就来一帧），所以不能只在起播时补一次：
   * 盯着「当前曲目」，重建之后也自动补回来。补全改的是曲目对象的属性，`current`
   * 依赖的是队列下标与对象引用，改属性不会反过来触发这个 watch，不会形成循环。
   */
  watch(
    current,
    (track) => {
      if (track) void enrichMetadata(track);
    },
    { immediate: true },
  );

  /**
   * 起播不等待 play() 收敛。桌面端的 src 是 /media/<id>，缓冲、切歌打断时那个
   * Promise 可能长期 pending，把 start() 的 finally 一起挂住，loading 就再没人清。
   * playing / pause 交给媒体事件，错误在这里单独收口。
   */
  function beginPlayback(element: HTMLAudioElement, token: number): void {
    void element.play().catch((caught: unknown) => {
      // 被新的一轮取代、或被切歌打断（AbortError）都不是错误。
      if (token !== loadToken) return;
      if (caught instanceof DOMException && caught.name === 'AbortError') return;
      const message = caught instanceof Error ? caught.message : '播放失败';
      error.value = message;
      playing.value = false;
      loading.value = false;
      toast.error(message);
    });
  }

  /** play() 收敛后无条件收掉这一轮的 loading：成功、失败、被打断都算。 */
  function settleLoading(pending: Promise<void>): void {
    const done = (): void => {
      loading.value = false;
    };
    void pending.then(done, done);
  }

  /* ---------------- 远端输出 ---------------- */

  /**
   * 把播放交给远端设备。
   *
   * 调用后本机 audio 元素立即暂停——否则同一首歌会在两处同时响。
   * 从当前进度接着放，切过去不会重头开始。
   *
   * **已经在投放时，这个调用是「再加一台」而不是「换一台」**：
   * 用户点第二台设备的投放，期望的是两台一起响，不是第一台停掉。
   * 追加逻辑在 `addRemoteTarget` 里。
   */
  async function attachRemote(output: RemoteOutput): Promise<boolean> {
    const track = current.value;
    if (!track) {
      toast.error('当前没有在放的歌');
      return false;
    }

    /*
     * 一起听期间不允许把声音投到局域网设备。
     *
     * 房间的「播完切下一首」依赖本机 audio 的 ended 事件，而远端接管后
     * 本机根本不播——投过去房间就再也不会自动切歌，所有人卡在同一首。
     * 与其让用户遇到这种半死不活的状态，不如直接挡住。
     */
    if (roomEndedHook) {
      toast.error('一起听期间不能投放到局域网设备，请先退出房间');
      return false;
    }

    // 已经在投放了：这一台是加进去，不是替换掉原来的。
    if (remote.value) {
      const added = await addRemoteTarget(output);
      if (!added) return false;

      /*
       * 只投新设备，老设备不重投。
       *
       * 不能对整组调 `remote.value.playTrack()`：那会让每一台都重走
       * `SetAVTransportURI`，而老设备正在播——重设 URI 会打断它，
       * 接着 `resumeAt` 又要重新定位。用户看到的是「投第二台，
       * 两台都不对劲」。
       *
       * 位置用 `preciseTime()` 而不是 `currentTime`：后者只靠
       * `timeupdate` 刷新（约 4Hz），续播基准会差零点几秒。
       */
      const at = preciseTime();
      const started = await output.playTrack(track, at);
      if (!started) {
        // 这一台没起来：把它摘掉，别让组里留一台不出声的。
        removeRemoteTarget(output.id);
        toast.error('这台设备投放失败');
        return false;
      }

      /*
       * 然后让老设备也播起来：追加设备 = 整组一起播。
       *
       * 老设备可能停在暂停态（用户先暂停再投第二台很常见）。这时只发
       * `Play` 有的设备不认——DLNA 各厂商实现不一致，有些在
       * `PAUSED_PLAYBACK` 上收到 Play 会回 Fault。所以发 `resume`，
       * 协议层自己会处理不生效的情况。`resume` 对已在播的设备是幂等的。
       */
      await remote.value?.resume().catch(() => { /* 单台失败不影响其它 */ });
      playing.value = true;
      intendsToPlay.value = true;
      /*
       * **不把本机音量推给新加进来的设备。**
       *
       * 每台设备的音量是用户按房间环境单独调好的：客厅电视 20、
       * 卧室音箱 60。电脑的音量只对电脑自己有意义，推过去等于
       * 替用户改掉了他调好的东西，他还得再跑一趟电视才能调回来。
       *
       * 控制条上的音量滑杆仍然可用——那是用户**主动**下发的指令，
       * 和自动同步是两回事。
       */
      return true;
    }

    /*
     * 冷启动时先把音频地址解析出来：应用刚起来、还没播放过任何东西时
     * `<audio>.src` 是空的，而两个协议都依赖它（MiPlay 要拿地址去
     * 解码编码，DLNA 靠它填 `loadedKey`）。
     *
     * 用一个只解析不投送的假输出：`start()` 看到 `remoteOutput` 会走
     * 远端分支不出声，但那个分支还会顺手 `playTrack`——这里不需要，
     * 投送由下面的代码统一发起。所以把 `playTrack` 覆盖成空实现，
     * 其余 getter 靠 `Object.create` 继承，不用逐个转发。
     */
    if (loadedKey !== track.key) {
      const previousRemote = remote.value;
      const probe = Object.create(output) as typeof output;
      probe.playTrack = async () => true;
      remote.value = probe;
      try {
        await start();
      } finally {
        remote.value = previousRemote;
      }
    }

    /*
     * **先取位置，再停本机声音。**
     *
     * 顺序反了会拿到错的位置：`element.pause()` 之后本机 `<audio>` 的
     * `currentTime` 就冻住了，而 `preciseTime()` 在本机分支读的正是它。
     * 从妙播切过来时（妙播只静音不暂停，audio 一直在真实播放），
     * 先 pause 就把「此刻」冻结成一个即将过期的值，虽然差得不多，
     * 但配合下面 `playing = false` 之后的早退分支，误差会被放大。
     */
    const element = ensureAudio();
    /*
     * 起播位置。
     *
     * `preciseTime()` 读本机 audio 的时钟（本机模式）或轮询外推（远端）。
     * 但换协议交接时它可能偏小：上一个协议退出前把位置回写到 audio，
     * 而那时 audio 常常只有 `HAVE_METADATA`，赋值可能被忽略——
     * 结果读到的是投送瞬间的旧值，几十秒的偏差就是「回到开头」。
     *
     * 所以拿 `furthestPosition`（轮询累积的最远进度）兜一下：
     * 算出来的值比它小超过 `HANDOFF_SLACK` 就说明回写失败了，用下限。
     * 正常播放时 `preciseTime()` 本来就该 >= 最远进度，不会触发。
     */
    let startAt = preciseTime();
    if (furthestPosition > 0 && startAt < furthestPosition - HANDOFF_SLACK) {
      console.warn(
        `[remote] 起播位置回退（${startAt.toFixed(1)}s → ${furthestPosition.toFixed(1)}s），用最远进度兜底`,
      );
      startAt = furthestPosition;
    }
    // 先把本机声音停掉，避免解析地址那几秒里两处同时出声。
    if (!element.paused) element.pause();
    /*
     * 记下投送前的播放态。
     *
     * 用 `intendsToPlay`（用户意图）而不是 `playing`：后者会被内部流程
     * 临时改（`start()` 切歌时置 false），拿它判断会把「用户暂停了」
     * 和「内部正在切歌」混为一谈。
     *
     * 首次投送也必须尊重暂停态，否则「暂停 → 投送一台」会突然响起来。
     */
    const wasPlaying = intendsToPlay.value;
    playing.value = false;

    /*
     * 先挂上再推：`playTrack` 内部会判断「是不是已经被接管」来决定
     * 要不要自己开轮询。晚挂的话 store 会多开一个定时器，
     * 同一台设备就被问两遍。
     */
    remote.value = output;

    /*
     * 记下**投送前**的本机音量，退出投放时还原。
     *
     * 必须在 `playTrack` 之前取：之后 `volume` 就会被设备侧的音量覆盖
     * （轮询读回、遥控器调整都会写它），那时再记就是设备的值了。
     *
     * 只在首次接管时记。追加设备（上面的分支）不该覆盖这个值——
     * 那时 `volume` 可能已经被第一台设备改过了。
     */
    const recordedVolume = volumeBeforeRemote === null;
    if (recordedVolume) {
      volumeBeforeRemote = volume.value;
      mutedBeforeRemote = muted.value;
    }

    const ok = await output.playTrack(track, startAt);
    if (!ok) {
      // 推送失败就退回本地，别让用户面对一个「什么都不响」的界面。
      remote.value = null;
      /*
       * 只有**这次**才记的快照要清掉，别动之前那台留下的。
       *
       * 首次投放失败时这份快照是刚记的，留着会让下一次投送用上过期的
       * 旧值（这期间用户可能又调过音量）。但如果是「已在投放、追加第二台
       * 失败」，`volumeBeforeRemote` 是第一台投送时记的，清掉它会导致
       * 整组退出后音量不还原。
       */
      if (recordedVolume) {
        volumeBeforeRemote = null;
        mutedBeforeRemote = null;
      }
      toast.error('投放失败，已退回本机播放');
      return false;
    }

    /*
     * **不把本机音量推给设备。**
     *
     * 每台设备的音量是用户按房间环境单独调好的，电脑音量只对电脑
     * 自己有意义。推过去会改掉用户调好的值，他还得再跑一趟设备才能
     * 调回来。
     *
     * 控制条上的音量滑杆仍然可用——那是用户**主动**下发的指令。
     *
     * 退出投放时本机音量要回到投送前的值（见 `detachRemote`），
     * 否则控制条会停在投放中调出来的那个数字上。
     */

    /*
     * 恢复投送前的播放态。`playTrack` 已经让设备开始放了，所以用户
     * 投送前是暂停的话，这里要补一次 pause 按回去。
     *
     * 顺序：先 pause 再置 `playing`。反过来 `playing` 的 watcher 会先
     * 看到 true 去 resume，和这里的 pause 打架。
     */
    if (!wasPlaying) {
      await remote.value?.pause().catch(() => { /* 单台失败不影响其它 */ });
    }
    playing.value = wasPlaying;
    startRemotePolling();
    return true;
  }

  /**
   * 往当前投放组里再加一台设备。
   *
   * 三种情况：
   * 1. 组里已经有这台 → 什么都不做，返回 true（幂等，重复点投放不算错）；
   * 2. 当前只有一台设备（单个输出）→ 把它和新的那台**合成一个组**，
   *    这样 `player` 才能同时控制两台；
   * 3. 当前已经是组 → 直接 `add`。
   *
   * 第 2 步是关键：单设备时 `remote` 是一个普通输出，没法往里加东西，
   * 得先升级成 `GroupOutput`。
   */
  async function addRemoteTarget(output: RemoteOutput): Promise<boolean> {
    const currentOutput = remote.value;
    if (!currentOutput) return false;

    // 已经在组里了：重复点投放不是错误。
    if (currentOutput.targets.includes(output.id)) return true;

    if (isGroupOutput(currentOutput)) {
      currentOutput.add(output);
      return true;
    }

    /*
     * 单台升级成组。
     *
     * 注意：不能先 release 旧的——那会把正在放的那台停掉。
     * 这里是把旧输出**装进**新组里继续用，设备完全不受影响。
     */
    const group = createFanoutOutput([currentOutput, output]);
    remote.value = group;
    return true;
  }

  /**
   * 把一台设备从投放组里摘掉，并停掉它。
   *
   * 用于「只停这一台」：组里还有别的设备时，用户点某张卡片的电源键
   * 应该只让那台停下，不是整组一起停。
   *
   * 摘掉之后组里空了，就整体退回本机播放。
   */
  async function removeRemoteTarget(id: string): Promise<void> {
    const output = remote.value;
    if (!output || !output.targets.includes(id)) return;

    // 只剩这一台：整组退出，退回本机。
    if (output.targets.length <= 1) {
      await detachRemote(false);
      return;
    }

    if (!isGroupOutput(output)) return;

    /*
     * 先停这一台，再从组里摘。
     *
     * 顺序反过来的话，`alive` 已经变成 false，`release` 会跳过它，
     * 设备就继续放着了。
     */
    const child = output.children.find((item) => item.id === id);
    if (child) {
      await child.release().catch(() => {
        // 设备可能已经掉线，摘掉这件事本身仍然算完成。
      });
    }
    output.remove(id);
  }

  /**
   * 结束远端接管，把声音收回本机。
   *
   * `keepPlaying` 为 true 时从设备当前进度接着在本机放，
   * 用户切回来不会听到重头开始。
   */
  async function detachRemote(keepPlaying = true): Promise<void> {
    const output = remote.value;
    if (!output) return;

    /*
     * **退出投放时要把设备的位置留下来。**
     *
     * 两个协议接管本机的方式不一样，所以位置来源也不能一刀切：
     *
     * - **DLNA**：`attachRemote` 里 `element.pause()` 真的把本机
     *   `<audio>` 停住了，它冻在投送那一刻。真实进度只有轮询知道，
     *   所以要用 `preciseTime()`（把采样外推到此刻）。
     *
     * - **MiPlay**：`miplayCoordinator` 只是 `muted = true`，本机
     *   `<audio>` **一直在播**，它的 `currentTime` 就是真实进度，
     *   而且比主进程推算的 `positionSeconds` 更跟手。
     *
     * 一律用 `preciseTime()` 的话，MiPlay 那条路会拿到主进程推算的
     * 位置——它按「已送出 − 缓冲」算，比实际播到的位置略靠前，
     * 而且切协议那一刻可能刚跳变过。反过来一律用 audio 的时钟，
     * DLNA 那条路会拿到冻结的旧值。所以要分开取。
     */
    const element = audio;
    const audioLive = element !== null && !element.paused && element.readyState >= 2;
    const at = audioLive ? element.currentTime : preciseTime();
    const wasPlaying = playing.value;
    /*
     * 交接前把「最远进度」推进到当前值。
     *
     * 它是下一次投送的兜底下限。这里算出来的 `at` 已经是最可信的位置
     * （audio 在播就用 audio 的时钟，否则用轮询外推），比之前轮询累积的
     * 更准，所以直接抬到 `at`。
     */
    if (at > furthestPosition) furthestPosition = at;

    // 位置回写本机 audio：`preciseTime()` 在本机模式下读它的时钟。
    // 不写的话，断开后立刻再投送会读回冻结的旧值。
    if (element) {
      try {
        if (Number.isFinite(at) && Math.abs(element.currentTime - at) > 0.25) {
          element.currentTime = at;
        }
      } catch {
        // 还没加载好时赋值会抛，忽略：currentTime 那一路仍然是对的。
      }
    }
    currentTime.value = at;

    stopRemotePolling();

    /*
     * 先清 remote，再 fire-and-forget release。
     *
     * 旧注释说「先 release 再清 remote」是怕 release 判断「是不是还在接管」
     * 来决定停止路径，但现在 fanout.release() 和各单设备 release() 已经
     * 不依赖 remote 状态了——它们只做 Stop/Pause 指令并发。
     *
     * 这样做的好处：
     * - 顶栏 chip、底栏 remote 状态、任何依赖 isRemote 的 UI **瞬间消失**
     * - 不会被设备死了之后 SOAP Stop 超时（几秒）卡 UI
     *
     * release 失败也不影响——设备已经死了，Stop 指令发过去没人接也无所谓。
     */
    remote.value = null;

    /*
     * **把本机音量还原成投送前的值。**
     *
     * 远端接管期间 `volume` 被设备侧的音量覆盖过（轮询读回、遥控器
     * 调整、用户拖控制条滑杆都会写它）。不还原的话，退出投放后控制条
     * 停在「投放中调出来的那个数字」上，而本机 `<audio>` 还是投送前的
     * 音量——界面显示 20、耳朵听到 80，用户以为音量坏了。
     *
     * 顺序在 `remote.value = null` 之后：`setVolume` 内部会判断
     * `remote.value` 来决定下发给设备还是本机，提前还原会被当成
     * 一次「给设备调音量」的指令发出去。
     */
    if (volumeBeforeRemote !== null) {
      volume.value = volumeBeforeRemote;
      volumeBeforeRemote = null;
    }
    if (mutedBeforeRemote !== null) {
      muted.value = mutedBeforeRemote;
      mutedBeforeRemote = null;
    }
    /*
     * 本机 `<audio>` 也要跟着设。
     *
     * 接管期间 audio 的音量从没被动过，它本来就是投送前的值——这一步
     * 是为了「接回来继续播」时界面和实际一致。`audio` 可能还没建
     * （冷启动就退出投放），所以先判空。
     */
    if (audio) {
      audio.volume = volume.value;
      audio.muted = muted.value;
    }
    persistSoon();

    // 采样点作废：退出投放后 `preciseTime()` 要走本机 audio 的时钟，
    // 留着旧采样值会让它继续按墙钟外推一段。
    remoteSampleAt = 0;
    remoteSamplePosition = 0;
    // 间隔也归零：下次接管可能是另一种协议，周期不一样。
    remoteSampleGapMs = 0;
    /*
     * `await` 而不是 fire-and-forget。
     *
     * 各协议的 `release()` 现在还会同步自己的投放列表（MiPlay 的
     * `activeIds`、DLNA 的 `activeIds` 等）。不 await 的话，调用方
     * 紧接着读 `activeIds` 会拿到旧值——卡片封面还在、状态词已经变
     * 「空闲」，用户看到「没退干净」。
     *
     * 代价是 UI 要等设备的 Stop 指令往返（SOAP 超时可能几秒）。
     * 但 `remote.value` 已经先清了，顶栏 chip 和底栏立即消失，
     * 剩下的只是卡片自己的清理，值得等。
     */
    /*
     * 诊断日志：Stop 指令的往返耗时。
     *
     * 这里 `await` 住设备的 Stop（SOAP 往返，可能几百毫秒到几秒）。
     * 如果新协议在这之后才发 Play，就没问题；如果新协议先发了 Play、
     * 这条 Stop 后到，设备就会被停掉——用户看到「投上去了但暂停」。
     * 记录起止时刻，配合 attachRemote 的日志就能看出先后。
     */
    await output.release().catch(() => {});

    /*
     * 清掉切歌相关的残留状态。
     *
     * `advancing` 是「正在推下一首」的锁，播完判定要求它为 false。
     * 如果用户恰好在切歌途中退出投放，它会留在 true；而它的保险丝
     * `advancingWatchdog` 也在这个函数外面，可能已经跑完或被清掉——
     * 于是下次投放后播完判定永远不成立，表现是「再也不会自动切歌」。
     *
     * `remoteEndedToken` / `remoteAdvanceFailures` 同理：它们记的是
     * 「第几次推送」，换了一轮接管之后这些值都该从头开始。
     */
    if (advancingWatchdog !== undefined) {
      window.clearTimeout(advancingWatchdog);
      advancingWatchdog = undefined;
    }
    advancing = false;
    remoteAdvanceFailures = 0;
    remoteEndedToken = -1;
    remoteFailures = 0;

    /*
     * `keepPlaying = false` 只表示「不要把声音收回本机继续放」，
     * **不代表用户想暂停**。
     *
     * 换协议投放走的正是这条路径（旧协议 release → 新协议 attachRemote），
     * 中间必然经过这里。如果顺手把 `intendsToPlay` 也清成 false，
     * 紧接着的 `attachRemote` 会读到 `wasPlaying = false`，
     * 投送完主动 `pause()` 把新设备按回去——用户看到「换协议后是暂停的，
     * 得手动点播放」。
     *
     * 所以这里只改 `playing`（此刻在不在出声），
     * 不动 `intendsToPlay`（用户想不想听）。
     */
    if (!keepPlaying || !wasPlaying) {
      playing.value = false;
      return;
    }

    // 从设备停下的位置接着在本机放。
    pendingSeek = at;
    await start();
  }

  /** 拉一次远端状态，写回控制条。 */
  function syncRemoteState(): void {
    const output = remote.value;
    if (!output) return;

    /*
     * 先让设备刷新一次数据，再读 `status()`。
     *
     * 顺序不能反：`status()` 只是读缓存，不刷新的话控制条会一直
     * 停在投送那一刻的值，看起来像「卡住了」。
     */
    void output
      .refresh()
      .then((fresh) => {
        /*
         * **设备断开要在这里先拦。**
         *
         * 断开之后 `refresh()` 必然返回 false（会话没了），如果只在
         * `applyRemoteStatus` 里判 `lost`，那条路径根本走不到——
         * 失败分支直接 return 了。
         *
         * 而失败累计到 `REMOTE_MAX_FAILURES` 才收回本机，这期间
         * 播放器已经把「stopped」当成「播完了」，一直在切歌。
         *
         * 所以断开信号必须在失败分支也读一次。
         */
        if (output.lost) {
          console.log('[remote] 设备已断开，退出投放');
          /*
           * **这里不弹 toast。**
           *
           * 各协议 store 在收到 `session-ended` 时已经弹过一条
           * 「设备意外断开：…」了（见 `miplay.ts`）。
           * 这里再弹一次用户会看到两条一模一样的提示。
           *
           * player 只负责收尾：退出投放、退回本机。
           */
          void detachRemote(false).catch(() => { /* 已经断了 */ });
          return;
        }
        if (!fresh) {
          remoteFailures += 1;
          console.warn(
            `[remote] refresh 失败 ${remoteFailures}/${REMOTE_MAX_FAILURES}`,
            'lost=', output.lost,
            'stopped=', output.stopped,
          );
          if (remoteFailures >= REMOTE_MAX_FAILURES) {
            console.warn('[remote] 连续失败达上限，收回本机播放');
            toast.error('设备失去响应，已收回本机播放');
            void detachRemote(true);
          }
          return;
        }
        remoteFailures = 0;
        applyRemoteStatus(output);
      })
      .catch((e: unknown) => {
        remoteFailures += 1;
        console.warn('[remote] refresh 抛错:', e);
      });
  }

  /** 把设备状态写进控制条，并判断是否该切下一首。 */
  function applyRemoteStatus(output: RemoteOutput): void {
    // 期间可能已经解除了接管，别再往界面上写。
    if (remote.value !== output) return;

    /*
     * 设备**断开**了（意外退出、断电、Wi-Fi 断）。
     *
     * **必须放在 `status()` 判空之前。**
     *
     * 设备断开后 `status()` 返回 `null`（各协议都会把状态缓存删掉），
     * 而下面的 `if (!status) return;` 会直接吃掉这个事件——于是
     * 「断开」永远传不到切歌判定那里。
     *
     * 而 `stopped` 在状态为空时默认返回 `true`（见各 `outputFor`），
     * 播放器就把它当成「这首放完了」，切下一首 → 新会话刚建又断 →
     * 又切一首…… 用户看到的是「一直跳下一曲但没声音」。
     *
     * 所以先拦这里：彻底退出投放，退回本机，不切歌。
     */
    if (output.lost) {
      console.log('[remote] 设备已断开，退出投放');
      /*
       * 只处理一次。
       *
       * `detachRemote` 之后 `remote.value` 变 null，这段不会再进来；
       * 但同一轮里 `applyRemoteStatus` 可能被调多次（多设备 fanout
       * 逐台刷新），用 token 挡住重复执行。
       */
      if (remoteEndedToken !== remotePlaybackToken) {
        remoteEndedToken = remotePlaybackToken;
        void detachRemote(false).catch(() => { /* 已经断了 */ });
      }
      return;
    }

    const status = output.status();
    if (!status) return;

    /*
     * 推送成功过（`remotePlaybackToken` 变了）就把切歌失败计数清零。
     *
     * 少了这一步，计数在耗尽后永远不归零：用户手动切一首成功之后，
     * 下一次播完又会被那个陈旧计数挡住——等于这台设备再也自动切不了歌。
     */
    if (remoteAdvanceToken !== remotePlaybackToken) {
      remoteAdvanceToken = remotePlaybackToken;
      remoteAdvanceFailures = 0;
    }

    currentTime.value = status.position;
    /*
     * 记下采样点：`preciseTime()` 靠它把离散的轮询值外推成连续位置。
     *
     * 时间戳取「拿到这一刻」而不是设备侧时间——外推只是补采样间隔，
     * 不追求绝对精确，差几十毫秒看不出来。
     */
    const sampledNow = Date.now();
    if (remoteSampleAt > 0) {
      /*
       * 实测采样间隔，供 `preciseTime()` 定外推窗口。
       *
       * 用指数平均压掉单次抖动：0.7 旧值 + 0.3 新值，偶发的一次慢轮询
       * 不会立刻把窗口拉宽。
       */
      const gap = sampledNow - remoteSampleAt;
      remoteSampleGapMs = remoteSampleGapMs > 0 ? remoteSampleGapMs * 0.7 + gap * 0.3 : gap;
    }
    remoteSamplePosition = status.position;
    remoteSampleAt = sampledNow;
    // 记住最远进度，换协议交接时当兜底（见 `furthestPosition`）。
    if (status.position > furthestPosition) furthestPosition = status.position;
    duration.value = status.duration;
    playing.value = status.playing;
    /*
     * **`intendsToPlay` 也要跟着设备走。**
     *
     * 它记录的是「用户想不想听」，而 `playing` 只是「此刻在不在出声」。
     * 远端接管时这两个会被拆开：设备在放 → `playing = true`，但如果
     * `intendsToPlay` 还停在投放前的 false，下一次 `attachRemote` 会读到
     * `wasPlaying = false`，于是投送完主动 `pause()` 把设备按回去——
     * 用户看到的就是「换协议之后是暂停状态」。
     *
     * 只在设备明确报「在播」时同步为 true。反过来不设 false：
     * 设备报 STOPPED 可能是播完了，那属于内部流程，不该被当成
     * 「用户按了暂停」——否则自动切歌后 `intendsToPlay` 会被反复清掉。
     */
    if (status.playing) intendsToPlay.value = true;

    /*
     * 音量 / 静音跟着设备走：用户拿遥控器调了电视之后，控制条要反映
     * 设备实际的音量，而不是投放时那个值。
     *
     * 按整数刻度（0–100）比较，不用小数：`0.31 - 0.30` 在浮点下正好
     * 等于 `0.01`，和阈值比会卡在边界上，同一个值忽而写忽而不写。
     * 判定细节见 `player/volumeIntent.ts`。
     */

    // --- 音量 ---
    const now = Date.now();
    const deviceVolume = output.volume;
    if (deviceVolume !== null) {
      const devicePercent = Math.round(Math.min(100, Math.max(0, deviceVolume)));
      const playerPercent = Math.round(volume.value * 100);
      switch (judgeIntent(volumeIntent, devicePercent, now)) {
        case 'settled':
          // 设备已生效，保护使命完成。
          volumeIntent = clearIntent();
          break;
        case 'pending':
          // 设备还没跟上，跳过本轮回写。
          break;
        case 'external':
          // 既不是 intent 也不是旧值 → 遥控器改了，立即同步。
          volumeIntent = clearIntent();
          if (Math.abs(devicePercent - playerPercent) > 1) {
            volume.value = devicePercent / 100;
          }
          break;
        default:
          // 保护期外（或数据不全）：直接同步。
          if (Math.abs(devicePercent - playerPercent) > 1) {
            volume.value = devicePercent / 100;
          }
      }
    }

    // --- 静音（同逻辑） ---
    const deviceMuted = output.muted;
    switch (judgeIntent(muteIntent, deviceMuted, now)) {
      case 'settled':
        muteIntent = clearIntent();
        break;
      case 'pending':
        break;
      case 'external':
        muteIntent = clearIntent();
        if (deviceMuted !== muted.value) muted.value = deviceMuted;
        break;
      default:
        if (deviceMuted !== muted.value) muted.value = deviceMuted;
    }

    /*
     * 设备自然播完：推下一首。
     *
     * 判完的依据在 `RemoteOutput.stopped` 里（各协议自己攒证据），这里只负责
     * 「一次推送只处理一次播完」。`advancing` 挡住推歌那一两秒里的重复轮询；
     * `remoteEndedToken` 挡住推完之后设备仍然报 STOPPED 的后续轮询——
     * 少了它，队尾那一首会被反复处理，电视上会弹一串失败提示。
     */
    if (
      output.stopped &&
      !loading.value &&
      !advancing &&
      remoteEndedToken !== remotePlaybackToken &&
      remoteAdvanceFailures < REMOTE_ADVANCE_RETRIES
    ) {
      remoteEndedToken = remotePlaybackToken;
      advancing = true;
      console.log(
        '[remote] 判定播完，切下一首。lost=',
        output.lost,
        'stopped=',
        output.stopped,
        'alive=',
        output.alive,
      );
      /*
       * 单曲循环要在设备上重放同一首：`next()` 是「往后走」的语义，
       * 在单曲循环下会跳掉这首，和本机的行为对不上。
       */
      const task =
        repeat.value === 'one'
          ? (() => {
              pendingSeek = 0;
              currentTime.value = 0;
              duration.value = current.value?.durationMs ? current.value.durationMs / 1000 : 0;
              return start();
            })()
          : next(true);
      if (advancingWatchdog !== undefined) window.clearTimeout(advancingWatchdog);
      advancingWatchdog = window.setTimeout(() => {
        advancingWatchdog = undefined;
        advancing = false;
      }, REMOTE_ADVANCE_TIMEOUT_MS);
      /*
       * `start()` 内部把「推送失败」catch 掉了，不会往外抛——所以不能靠
       * reject 分支判断成败。真正可靠的信号是 `remotePlaybackToken`：
       * 它**只在推送成功时**自增（见 `start()` 的三个远端分支）。
       *
       * 推送失败时 token 不变，`remoteEndedToken` 又刚刚被记成当前值，
       * 两者相等，播完判定就永久锁死了——设备停在最后一帧再也不切歌。
       * 这就是「有时候播完不会自动播放下一首」的根因之一。
       */
      const tokenBefore = remotePlaybackToken;
      void task
        .then(
          () => {
            if (remotePlaybackToken !== tokenBefore) {
              // 真的推上去了：token 已自增，下一首播完还能再触发。
              remoteAdvanceFailures = 0;
              return;
            }
            remoteAdvanceFailures += 1;
            // 退回凭证，让下一轮轮询重试（最多 REMOTE_ADVANCE_RETRIES 次）。
            remoteEndedToken = -1;
            const reason = error.value || '推送失败';
            if (remoteAdvanceFailures >= REMOTE_ADVANCE_RETRIES) {
              toast.error(`连续 ${remoteAdvanceFailures} 次切歌失败：${reason}`);
            } else {
              console.warn(
                `[remote] 切歌失败 ${remoteAdvanceFailures}/${REMOTE_ADVANCE_RETRIES}: ${reason}`,
              );
            }
          },
          (caught: unknown) => {
            remoteAdvanceFailures += 1;
            remoteEndedToken = -1;
            console.warn('[remote] 切歌抛错:', caught);
          },
        )
        .finally(() => {
          if (advancingWatchdog !== undefined) {
            window.clearTimeout(advancingWatchdog);
            advancingWatchdog = undefined;
          }
          advancing = false;
        });
    }
  }

  function startRemotePolling(): void {
    if (remoteTimer !== undefined) return;
    remoteFailures = 0;
    remoteTimer = window.setInterval(syncRemoteState, REMOTE_POLL_MS);
  }

  function stopRemotePolling(): void {
    if (remoteTimer === undefined) return;
    window.clearInterval(remoteTimer);
    remoteTimer = undefined;
  }

  /**
   * 解析某一首的播放地址，**不动播放器状态**。
   *
   * 给「投送到设备」这类需要一条地址、又不想碰本机播放的地方用。策略与
   * `start()` 完全一致（离线优先、一起听共享、直连 / 代理偏好），区别只是
   * 结果不落到 `<audio>` 上 —— 不换 src、不改 `playing`、不静音。
   *
   * 和 [ensureAudioSource] 的分工：那个是「让本机准备好这首」，会把地址
   * 写进元素、顺手置 `playing`；这个只是问一句「这首歌该用哪条地址」。
   *
   * @param track 要解析的曲目，不必是当前正在播的那首。
   * @throws 这首歌没有任何可用来源时抛错，调用方自己决定怎么提示。
   */
  async function resolveSourceFor(
    track: UnifiedTrack,
    signal?: AbortSignal,
  ): Promise<PlaybackSource> {
    const source = pickSource(track, preferredPlatform.value);
    if (!source) throw new Error('该歌曲没有可用的音源');

    return resolvePlaybackSource({
      track,
      source,
      quality: quality.value,
      vipShareMode: vipShareModeOf(source.platform),
      routeMode: routeMode.value[source.platform] ?? 'auto',
      proxyOnly: proxyOnly.value.includes(source.platform),
      shared: sharedSourceProvider?.(source.platform, track.key) ?? null,
      offlineUrl: offline.has(track.key) ? offlineApi.streamUrl(track.key) : null,
      offlineQuality: offline.itemOf(track.key)?.quality as Quality | undefined,
      signal,
    });
  }

  /**
   * 确保当前曲目的音频地址已解析到 `<audio>.src`，并返回它。
   *
   * 冷启动时 `src` 是空的：`start()` 从没跑过，地址自然没解析。
   * MiPlay 投送前必须先拿到地址去解码编码，所以这里给它一个入口。
   *
   * 用 `start()` 复用整套解析逻辑（离线直读、共享地址回退、音质选择
   * 都在里面），但要避免它真的让本机出声——`start()` 在有 `remote`
   * 时走远端分支（不调 `beginPlayback`），所以挂一个 `playTrack`
   * 直接返回 true 的探针输出，只为借它的解析流程。
   *
   * 已经解析过（`loadedKey` 匹配且 `src` 非空）就直接返回，不做多余往返。
   */
  async function ensureAudioSource(): Promise<string | undefined> {
    const track = current.value;
    if (!track) return undefined;

    const element = ensureAudio();
    if (loadedKey === track.key && element.src) return element.src;

    const previousRemote = remote.value;
    /*
     * 探针输出：`playTrack` 直接成功，只为让 `start()` 走远端分支。
     *
     * `Object.create` 继承原输出，`targets` / `volume` / `lost` 等
     * getter 通过原型链保持原样，不用逐个转发。
     * `remote` 本来就可能是 null（本机播放中），那时传一个最小占位。
     */
    const base: RemoteOutput = previousRemote ?? {
      id: '__probe__',
      label: 'probe',
      targets: [],
      playTrack: async () => true,
      pause: async () => {},
      resume: async () => {},
      seek: async () => {},
      status: () => null,
      refresh: async () => false,
      stopped: false,
      lost: false,
      alive: true,
      setVolume: async () => {},
      setMuted: async () => {},
      volume: null,
      muted: false,
      release: async () => {},
    };
    const probe = Object.create(base) as RemoteOutput;
    probe.playTrack = async () => true;

    remote.value = probe;
    try {
      await start();
    } catch {
      // 解析失败由 start() 内部提示，这里只保证不把异常抛给调用方。
    } finally {
      remote.value = previousRemote;
    }

    return ensureAudio().src || undefined;
  }

  async function start(): Promise<void> {
    const track = current.value;
    if (!track) return;

    /*
     * 换歌了就把「最远进度」清零。
     *
     * 它是给换协议交接兜底用的，只在同一首歌内有效。不清的话，
     * 上一首放到 3 分半、下一首刚开播，交接时会用 3 分半去兜底，
     * 直接把新歌顶到结尾——比原来的问题更糟。
     */
    if (loadedKey !== track.key) furthestPosition = 0;

    /*
     * 远端接管时**也要解析音频地址**。
     *
     * 之前这里直接 `remote.value.playTrack()` 然后 return，
     * 结果是切歌（下一首 / 自动切歌）时：
     *   - 界面歌名换成了新的；
     *   - 但 `<audio>` 的 src 还停在上一首；
     *   - miplay 的 coordinator 从 `element.src` 取音频去编码，
     *     于是把**旧歌又编码了一遍推给电视**。
     *
     * 用户看到的就是「手动下一首还是这首歌」。
     *
     * 现在远端模式走完整的解析流程拿到新 src，再交给设备。
     */
    const remoteOutput = remote.value;


    const source = activeSource.value;
    if (!source) {
      error.value = '该歌曲没有可用的音源';
      toast.error(error.value);
      loading.value = false;
      return;
    }

    // 新一轮起播先掐掉上一轮还在路上的地址解析：连点时旧响应回来也只能被丢弃，
    // 却在 BFF / CDN 侧多留一串会被中途打断的流。
    resolveAbort?.abort();
    const controller = new AbortController();
    resolveAbort = controller;

    loading.value = true;
    error.value = '';
    actualQuality.value = null;
    // 起播前先摘掉上一首的「共享」标识：解析失败提前返回时，界面不能继续显示它。
    usingShared.value = false;
    sharedBy.value = null;
    audioCache.value = null; // 重置缓存态，等 BFF resolve 完再查
    sharedFallback = null;
    resolvingSource = true;
    /*
     * 解析新地址期间先停掉上一首。否则歌名、进度已经指向新歌，耳朵里还在放旧歌，
     * 进度又被 resolvingSource 冻住，看起来就是「点错了 / 卡住了」。
     */
    const previous = ensureAudio();
    if (!previous.paused) previous.pause();
    playing.value = false;
    const token = ++loadToken;
    let srcSwapped = false;

    /*
     * **歌词现在就开始拉，和地址解析并行。**
     *
     * 之前三个分支（离线 / 共享 / 普通）都把 `loadLyric` 放在
     * `resolvePlay` **之后**，但那两步之间没有依赖——歌词只要
     * `platform + id`，而 `source` 在函数开头就确定了。
     *
     * 串行的代价是白等一次完整往返：`resolvePlay` 要过 BFF、可能还要
     * 跟上游拿地址，几百毫秒到一秒多；歌词接口只是查库。用户看到的是
     * 「歌已经开始放了，歌词空白一两秒才刷出来」——切歌越快越明显。
     *
     * 并行之后歌词通常比音频更早到，起播时歌词已经在位。
     *
     * `loadLyric` 内部有 `lyricToken` 守卫，切歌时旧响应会被丢弃，
     * 所以提前发起不会串台。
     */
    void loadLyric(source);

    try {
      /*
       * 挑地址这件事交给 `resolvePlaybackSource`：离线优先、一起听共享、
       * 直连 / 代理偏好都在那里，和「投送到设备」共用同一套策略。
       *
       * 这里只负责把结果落到本机 `<audio>` 上 —— 设 src、记档位、开播。
       */
      const resolved = await resolvePlaybackSource({
        track,
        source,
        quality: quality.value,
        vipShareMode: vipShareModeOf(source.platform),
        routeMode: routeMode.value[source.platform] ?? 'auto',
        proxyOnly: proxyOnly.value.includes(source.platform),
        shared: sharedSourceProvider?.(source.platform, track.key) ?? null,
        offlineUrl: offline.has(track.key) ? offlineApi.streamUrl(track.key) : null,
        offlineQuality: offline.itemOf(track.key)?.quality as Quality | undefined,
        signal: controller.signal,
      });
      if (token !== loadToken) return;

      const element = ensureAudio();
      element.src = resolved.url;
      srcSwapped = true;
      loadedKey = track.key;
      element.volume = volume.value;
      // 远端接管时本机必须静音：声音只从设备出
      element.muted = remoteOutput ? true : muted.value;

      usingDirect.value = resolved.direct;
      usingShared.value = resolved.shared;
      // 网关说这一条用的是别人分享的会员：播放条据此标「共享」。
      sharedBy.value = resolved.sharedBy;
      trial.value = resolved.trial;
      actualQuality.value = resolved.actualQuality;
      /*
       * 两条退路各归各的：直连失败退回代理，共享地址失败退回自己解析的那条。
       * 用 `resolved.direct` / `resolved.shared` 判断该记哪一条 —— 只记一条
       * 就够了，两处同时挂会让 `error` 处理里不知道该试哪个。
       */
      directFallback = resolved.direct ? resolved.fallback : null;
      sharedFallback = resolved.shared ? resolved.fallback : null;

      const offset = pendingSeek;
      pendingSeek = 0;
      if (offset > 0.5) element.currentTime = offset;
      currentTime.value = offset;
      resolvingSource = false;

      if (resolved.offline) {
        // offline 里的文件都是完整下载的，直接标 full
        audioCache.value = 'full';
      } else {
        // 查 BFF 侧的音频缓存状态（异步，不阻塞播放；token 避免竞态）
        probeAudioCache(source.platform, source.id, actualQuality.value, token);
      }
      updateMediaSession(track);

      /*
       * 远端接管：把这一首推给设备，本机不播。
       *
       * 这一支以前漏了，`beginPlayback()` 会把本机 `<audio>` 真的播起来，
       * 于是切歌后声音从电脑出、而电视那边还停在上一首。
       *
       * `element.src` 在上面已经换成新歌地址了，所以
       * `playTrack` 里 `currentAudioSrc()` 取到的是新歌——
       * 音频管线重新编码的就是新歌。
       */
      if (remoteOutput) {
        playing.value = false;
        const ok = await remoteOutput.playTrack(track, currentTime.value);
        playing.value = ok;
        if (ok) remotePlaybackToken += 1;
        if (!ok) error.value = '推送失败';
        return;
      }

      beginPlayback(element, token);

      if (resolved.trial) {
        toast.info(
          resolved.shared
            ? '共享的会员也拿不到完整音源，只能试听'
            : '该曲目仅能获取试听片段（受版权或会员限制）',
        );
      }
    } catch (caught) {
      if (token !== loadToken) return;
      const message = caught instanceof Error ? caught.message : '播放失败';
      error.value = message;
      if (srcSwapped) playing.value = false;
      else revertToLoaded();
      toast.error(message);
    } finally {
      if (resolveAbort === controller) resolveAbort = null;
      if (token === loadToken) {
        loading.value = false;
        resolvingSource = false;
      }
    }
  }

  /** 异步查本地音频缓存，结果写入 audioCache。token 用于防止上一首的回调覆盖当前首。 */
  function probeAudioCache(
    platform: string,
    trackId: string,
    quality: string,
    token: number,
  ): void {
    const key = `${platform}:${trackId}:${quality}`;
    // window.sakura 是 Electron preload 注入的，web 版没有；优雅降级跳过。
    const api = (window as { sakura?: { cache?: { audioCheck?: (k: string) => Promise<AudioCacheState> } } })
      .sakura;
    if (!api?.cache?.audioCheck) return;
    void api.cache
      .audioCheck(key)
      .then((state) => {
        if (token === loadToken) audioCache.value = state;
      })
      .catch(() => {
        // 查询失败按「无缓存」处理即可，别把未处理的 rejection 留在控制台。
        if (token === loadToken) audioCache.value = null;
      });
  }

  async function playTrack(
    track: UnifiedTrack,
    list?: UnifiedTrack[],
    sourcePlaylist?: string,
  ): Promise<void> {
    // 单独点一首 / 换一张列表都是明确的新意图，电台流到此结束。
    stopRadio();
    // 记录队列来源：传了歌单 id 就标上，没传（搜索/收藏/历史等）就清掉。
    sourcePlaylistId.value = sourcePlaylist ?? null;
    if (list && list.length > 0) {
      queue.value = [...list];
      index.value = Math.max(
        0,
        queue.value.findIndex((item) => item.key === track.key),
      );
    } else if (!queue.value.some((item) => item.key === track.key)) {
      queue.value = [track];
      index.value = 0;
    } else {
      index.value = queue.value.findIndex((item) => item.key === track.key);
    }

    pendingSeek = 0;
    currentTime.value = 0;
    duration.value = 0;
    await start();
  }

  async function playQueue(
    list: UnifiedTrack[],
    startIndex = 0,
    sourcePlaylist?: string,
  ): Promise<void> {
    if (list.length === 0) return;
    // 用户明确换了队列，电台流到此为止；否则会一直往别人的歌单后面追加电台歌。
    stopRadio();
    sourcePlaylistId.value = sourcePlaylist ?? null;
    queue.value = [...list];
    index.value = Math.min(Math.max(0, startIndex), list.length - 1);
    pendingSeek = 0;
    currentTime.value = 0;
    duration.value = 0;
    await start();
  }

  /** 播放队列里的第 `at` 首（队列本身不变，只挪指针）。 */
  async function playAt(at: number): Promise<void> {
    if (at < 0 || at >= queue.value.length) return;
    // 用户点了某首 = 想听。内部自动切歌不走这里。
    intendsToPlay.value = true;
    index.value = at;
    pendingSeek = 0;
    currentTime.value = 0;
    duration.value = 0;
    await start();
  }

  async function next(auto = false): Promise<void> {
    if (queue.value.length === 0) return;

    /*
     * 用户手动点「下一首」= 想听；自动切歌不算。
     *
     * 自动切歌时用户可能已经按了暂停（暂停期间一般不会自动切，
     * 但设备播完上报晚于暂停操作的情况是存在的），
     * 那种情况不该把意图翻成「要播」。
     */
    if (!auto) intendsToPlay.value = true;

    // 电台是「一路往前」的流：随机跳回听过的歌、或列表循环绕回开头都不合语义。
    const endlessRadio = Boolean(radio.value);
    let moved = false;
    if (!endlessRadio && shuffle.value && queue.value.length > 1) {
      let at = index.value;
      while (at === index.value) at = Math.floor(Math.random() * queue.value.length);
      index.value = at;
      moved = true;
    } else if (index.value < queue.value.length - 1) {
      index.value += 1;
      moved = true;
    } else if (endlessRadio) {
      /*
       * 电台撞到队尾：通常是提前续播还没回来（网络慢、或用户连点下一首）。
       * 只要还在电台模式就再要一批 —— 不因之前某次失败/空批次而放弃。
       * refillRadio 会复用在途请求，所以这里能等到那批补歌的结果。
       */
      const added = await refillRadio(true);
      if (added > 0 && index.value < queue.value.length - 1) {
        index.value += 1;
        moved = true;
      } else {
        // 续播还在路上（或刚失败进入冷却）：记住这个位置，补歌回来自动接着播。
        radioTailStopped = true;
        pause();
        seek(0);
        return;
      }
    } else if (repeat.value === 'all' || !auto) {
      index.value = 0;
      moved = true;
    } else {
      pause();
      seek(0);
      return;
    }

    pendingSeek = 0;
    currentTime.value = 0;
    duration.value = 0;
    if (moved) await start();
  }

  async function prev(): Promise<void> {
    if (queue.value.length === 0) return;
    // 用户点「上一首」= 想听。
    intendsToPlay.value = true;

    index.value = index.value > 0 ? index.value - 1 : queue.value.length - 1;
    pendingSeek = 0;
    currentTime.value = 0;
    duration.value = 0;
    await start();
  }

  function play(): void {
    // 用户意图：播放。内部流程不会改这个标志。
    intendsToPlay.value = true;
    // 远端接管：让设备继续，本机 audio 不参与。
    if (remote.value) {
      /*
       * 设备已经停了（这一首放完了，或被电视遥控器停掉）。
       *
       * 这时发 `Play` 是没用的：AVTransport 停在 STOPPED 之后必须先重新
       * `SetAVTransportURI` 才有内容可放，`Play` 只会回一个 Fault。
       * 用户看到的就是「按了播放没反应、卡在这一首」。
       * 所以直接重推当前这一首。
       */
      if (remote.value.stopped) {
        void start();
        return;
      }
      void remote.value.resume();
      playing.value = true;
      return;
    }
    const element = ensureAudio();
    if (!element.src) {
      void start();
      return;
    }
    if (element.paused) {
      void element.play().catch((caught: unknown) => {
        error.value = caught instanceof Error ? caught.message : '播放失败';
        toast.error(error.value);
      });
    }
  }

  function pause(): void {
    // 明确暂停 = 不想听：队尾等续播的那次自动接上也一并撤掉。
    radioTailStopped = false;
    // 用户意图：暂停。内部流程不会改这个标志。
    intendsToPlay.value = false;

    if (remote.value) {
      /*
       * 设备已经停了就别再发 Pause：AVTransport 在 STOPPED 上收到 Pause
       * 会回一个 Fault（701 之类），用户只会看到一串报错提示，
       * 而他要的只是「暂停」这个结果——结果其实已经成立了。
       */
      if (!remote.value.stopped) void remote.value.pause();
      playing.value = false;
      /*
       * 暂停不算「这一轮已经播完」：清掉凭证，让轮询在设备真的停到尾部时
       * 仍然能触发切歌。用户按暂停时设备报的是 PAUSED_PLAYBACK，
       * `stopped` 自己就会返回 false，所以这里清掉不会把暂停误判成播完。
       */
      if (!remote.value.stopped) remoteEndedToken = -1;
      return;
    }

    const element = ensureAudio();
    if (!element.paused) element.pause();
  }

  function toggle(): void {
    if (remote.value) {
      if (playing.value) pause();
      else play();
      return;
    }
    const element = ensureAudio();
    if (!element.src) {
      void start();
      return;
    }
    if (element.paused) play();
    else pause();
  }

  function seek(seconds: number): void {
    const target = Math.max(0, Math.min(seconds, duration.value || seconds));

    // 远端接管：定位交给设备，本机只更新界面。
    if (remote.value) {
      currentTime.value = target;
      /*
       * 设备已经停在 STOPPED 时 Seek 会回 Fault：没有「当前播放位置」可定位。
       * 界面照常把游标挪过去，等用户按播放（会重推这首）时再落到设备上。
       */
      if (!remote.value.stopped) void remote.value.seek(target);
      return;
    }

    const element = ensureAudio();

    if (!element.src) {
      currentTime.value = target;
      pendingSeek = target;
      return;
    }

    try {
      element.currentTime = target;
    } catch {
      // 元数据还没到位时浏览器可能拒绝，等 loadedmetadata 后用户再拖一次即可。
    }
    currentTime.value = target;
    updatePositionState();
    persistSoon();
  }

  function setVolume(value: number): void {
    const next = Math.min(1, Math.max(0, value));

    /*
     * 远端接管时音量下发给设备（换算成 0–100）。
     * 本机 audio 是暂停的，改它没有意义，反而会让「切回本机」时
     * 突然用一个用户没设过的音量。
     */
    if (remote.value) {
      /*
       * 开一段保护期：设备侧生效有延迟，这期间轮询读到的可能还是旧值。
       * 不保护的话，`applyRemoteStatus` 会把用户刚拖到的值覆盖回去，
       * 滑杆弹回原位——用户以为「调了没反应」。
       *
       * 旧值必须在 `volume.value` 赋值前取，否则和 intent 就是同一个值。
       */
      const target = Math.round(next * 100);
      volumeIntent = armIntent(target, Math.round(volume.value * 100), REMOTE_VOLUME_INTENT_MS, Date.now());
      void remote.value.setVolume(target);
      volume.value = next;
      persistSoon();
      return;
    }

    volume.value = next;

    const element = ensureAudio();
    element.volume = next;
    if (next > 0 && element.muted) element.muted = false;
    muted.value = element.muted;
    persistSoon();
  }

  /**
   * 只改本机音量，**不**下发给投送设备。
   *
   * 给「另一台设备在设备卡片上单独调我这台的音量」用（见 devices store 的
   * `case 'volume'`）。那条命令的意思是「把**这一台**的音量设成 X」，
   * 用 `setVolume` 会连投送目标一起调——本机若正在投送到别的设备，
   * 用户只动了一张卡片，其它设备的声音也跟着变了。
   *
   * 所以这里绕开 `remote` 分支，只写本地元素和状态。
   */
  function setLocalVolumeOnly(value: number): void {
    const next = Math.min(1, Math.max(0, value));
    volume.value = next;

    const element = ensureAudio();
    element.volume = next;
    if (next > 0 && element.muted) element.muted = false;
    muted.value = element.muted;
    persistSoon();
  }

  /**
   * 微调播放速率（跟随同步用）。
   *
   * 小偏差靠 1±0.05 追比 seek 便宜得多：seek 要重新缓冲、会卡一下，而 ±5% 在
   * `preservesPitch` 下只是轻微变速，听感上几乎察觉不到。用完必须复位为 1。
   */
  function setPlaybackRate(rate: number): void {
    // 远端设备不接受微调速率，跟随同步在远端模式下直接跳过。
    if (remote.value) return;
    const element = ensureAudio();
    const next = Math.min(1.1, Math.max(0.9, rate));
    if (element.playbackRate === next) return;
    element.playbackRate = next;
  }

  function toggleMute(): void {
    /*
     * 远端接管时静音要下发给设备：改本机 audio 元素的话，
     * 电视那边毫无反应，用户会以为按钮坏了。
     */
    if (remote.value) {
      const next = !muted.value;
      /*
       * 和音量同样的保护逻辑：设备侧 SetMute 也是异步生效的，
       * 轮询读到旧值会把用户刚设的状态覆盖回去。
       */
      muteIntent = armIntent(next, muted.value, REMOTE_VOLUME_INTENT_MS, Date.now());
      muted.value = next;
      void remote.value.setMuted(next);
      persistSoon();
      return;
    }

    const element = ensureAudio();
    element.muted = !element.muted;
    muted.value = element.muted;
    persistSoon();
  }

  /**
   * 暂停 / 恢复个人现场落盘（进入、退出房间时各调一次）。
   *
   * 恢复时立刻写一次：那一刻播放器上还是房间内容，但调用方紧接着就会摆回个人现场，
   * 队列的 watcher 会再写一遍正确的那份。
   */
  function setPersistencePaused(paused: boolean): void {
    if (persistencePaused === paused) return;
    persistencePaused = paused;
    if (!paused) persist();
  }

  /** 把「自然播完」交给房间（传 `null` 收回）；参数是本机刚播完那首的 key。 */
  function setRoomEndedHook(hook: ((endedKey: string) => void) | null): void {
    roomEndedHook = hook;
  }

  /**
   * 注入一起听会员共享的地址来源（传 `null` 收回）。
   *
   * 播放器每次起播时问一句：这首、这个平台，有没有「用对方会员」的地址。
   */
  function setSharedSourceProvider(provider: SharedSourceProvider | null): void {
    sharedSourceProvider = provider;
  }

  /** 远程控制用：直接设定模式，不弹提示，也不切换队列顺序。 */
  function setMode(next: PlayMode): void {
    shuffle.value = next === 'shuffle';
    repeat.value = next === 'one' ? 'one' : next === 'all' ? 'all' : 'off';
    persist();
  }

  function cycleMode(): void {
    const order: PlayMode[] = ['order', 'all', 'one', 'shuffle'];
    const at = order.indexOf(mode.value);
    const nextMode = order[(at + 1) % order.length] ?? 'order';

    shuffle.value = nextMode === 'shuffle';
    repeat.value = nextMode === 'one' ? 'one' : nextMode === 'all' ? 'all' : 'off';
    persist();

    const label: Record<PlayMode, string> = {
      order: '顺序播放',
      all: '列表循环',
      one: '单曲循环',
      shuffle: '随机播放',
    };
    toast.info(label[nextMode]);
  }

  async function setQuality(next: Quality): Promise<void> {
    if (next === quality.value) return;
    quality.value = next;
    actualQuality.value = null;
    persist();

    if (current.value && audio?.src) {
      pendingSeek = audio.currentTime || currentTime.value;
      await start();
    }
  }

  async function setPreferredPlatform(platform: Platform): Promise<void> {
    if (platform === preferredPlatform.value) return;
    if (!current.value?.sources.some((source) => source.platform === platform)) {
      toast.info('这首没有该平台的音源');
      return;
    }

    preferredPlatform.value = platform;
    persist();

    if (current.value && audio?.src) {
      pendingSeek = audio.currentTime || currentTime.value;
      await start();
    }
  }

  function enqueue(track: UnifiedTrack): void {
    if (queue.value.some((item) => item.key === track.key)) {
      toast.info('队列里已经有这首了');
      return;
    }
    queue.value = [...queue.value, track];
    if (index.value < 0) index.value = 0;
    persist();
    toast.success('已加入队列');
  }

  function playNext(track: UnifiedTrack): void {
    if (index.value < 0) {
      queue.value = [track];
      index.value = 0;
    } else {
      const rest = queue.value.filter((item) => item.key !== track.key);
      const at = Math.min(index.value + 1, rest.length);
      queue.value = [...rest.slice(0, at), track, ...rest.slice(at)];
    }
    persist();
    toast.success('已设为下一首');
  }

  function removeFromQueue(key: string): void {
    const at = queue.value.findIndex((item) => item.key === key);
    if (at < 0) return;

    const wasCurrent = at === index.value;
    queue.value = queue.value.filter((item) => item.key !== key);

    if (at < index.value) index.value -= 1;
    else if (wasCurrent) index.value = Math.min(index.value, queue.value.length - 1);

    if (queue.value.length === 0) {
      clearQueue();
      return;
    }
    if (wasCurrent && playing.value) void start();
    persist();
  }

  /** 按下标移除：队列面板拿到的是位置，不是 key。 */
  function removeFromQueueAt(at: number): void {
    const track = queue.value[at];
    if (track) removeFromQueue(track.key);
  }

  function clearQueue(): void {
    stopRadio();
    // 作废还在路上的加载，别让它回来又把刚清空的现场播上。
    loadToken += 1;
    resolveAbort?.abort();
    resolveAbort = null;

    /*
     * 队列清空了，设备上的声音也得停。不解除接管的话，电视会继续把
     * 当前这首放完，而界面上已经什么都没有了。
     *
     * 这里直接置 null 而不走 `detachRemote`：那条路会把设备进度回写到
     * 本机 audio 和 `currentTime`，而队列马上要清空，那些值没有意义。
     * 但**音量快照必须手动还原**——它由 `attachRemote` 记下、只有
     * `detachRemote` 会消费，漏掉的话音量就停在投放中的值上了。
     */
    if (remote.value) {
      const output = remote.value;
      stopRemotePolling();
      void output.release().catch(() => {
        // 设备可能已掉线，清队列这件事本身仍算完成。
      });
      remote.value = null;
      if (volumeBeforeRemote !== null) {
        volume.value = volumeBeforeRemote;
        volumeBeforeRemote = null;
      }
      if (mutedBeforeRemote !== null) {
        muted.value = mutedBeforeRemote;
        mutedBeforeRemote = null;
      }
    }
    /*
     * 切歌残留也一并清掉，理由同 `detachRemote`：`advancing` 留在 true
     * 会让下次投放后的播完判定永远不成立。
     */
    if (advancingWatchdog !== undefined) {
      window.clearTimeout(advancingWatchdog);
      advancingWatchdog = undefined;
    }
    advancing = false;
    remoteAdvanceFailures = 0;
    remoteEndedToken = -1;
    remoteFailures = 0;

    const element = ensureAudio();
    element.pause();
    element.removeAttribute('src');
    element.load();
    queue.value = [];
    index.value = -1;
    playing.value = false;
    loading.value = false;
    currentTime.value = 0;
    duration.value = 0;
    // 作废在途的歌词请求，别让它回来又把已清空的歌词填上。
    lyricToken += 1;
    lyricLoading.value = false;
    lyric.value = { lrc: '', trans: '', roma: '' };
    loadedKey = null;
    usingShared.value = false;
    sharedBy.value = null;
    sharedFallback = null;
    updateMediaSession(null);
    persist();
  }

  /* ------------------------------ 电台续播 ------------------------------ */

  /** 房间是否真的接管了本机播放（桌面端语义：roomEndedHook 存在 = 席位占着）。 */
  function roomControlsPlayback(): boolean {
    return Boolean(roomEndedHook);
  }

  function stopRadio(): void {
    radio.value = null;
    radioRetryAt = 0;
    radioTailStopped = false;
  }

  /** 向网关要一批：`reset` 表示新开一个电台，否则带上会话号与当前队列的 key 去重。 */
  async function fetchRadio(
    options: { reset?: boolean; exclude?: string[] } = {},
  ): Promise<UnifiedTrack[]> {
    const state = radio.value;
    if (!state || state.loading) return [];
    radio.value = { ...state, loading: true };
    try {
      const batch = await musicApi.radio(
        state.platform,
        options.reset ? undefined : state.session || undefined,
        6,
        options.exclude ?? [],
      );
      if (radio.value && radio.value.platform === state.platform) {
        radio.value = {
          platform: batch.platform,
          session: batch.session,
          loading: false,
          /*
           * 网关的 hasMore 只说明「这一批有没有拿到新歌」，不是电台流的开关：
           * 上游把听过的歌又推一遍很常见，采信它会让一次抖动永久停播。
           * 电台流只由 stopRadio()（用户换歌单）结束，空批次交给冷却重试。
           */
          hasMore: true,
        };
      }
      return batch.items;
    } catch (error) {
      radioRetryAt = Date.now();
      if (radio.value && radio.value.platform === state.platform) {
        radio.value = { ...state, loading: false };
      }
      // 续播失败不弹 toast（timeupdate 每 250ms 一拍会刷屏），留日志、冷却后自动重试；
      // 首次接入失败则要说清楚为什么没歌。
      if (options.reset) {
        toast.error(error instanceof Error ? error.message : '电台接入失败');
      } else {
        console.warn('[sakura] 电台续播失败，稍后重试', error);
        if (Date.now() - radioErrorAt > 60_000) {
          radioErrorAt = Date.now();
          const reason = error instanceof Error ? error.message : '未知错误';
          toast.error(`电台续播失败：${reason}；请确认网关已重启，或点「下一首」重试`);
        }
      }
      return [];
    }
  }

  /**
   * 开始听一个平台的电台。
   *
   * `initialTracks` 是首页卡片背后那一整批（网易云私人 FM 3 首、QQ 猜你喜欢 5 首）：
   * 发现页已经把它们取回来了，卡片只是把第一首画成封面。直接整批入队、按顺序放完，
   * **点开时一次电台请求都不打**；等最后一首开始播了，再由 maybeRefill 去要下一批。
   */
  async function startRadio(
    platform: Platform,
    initialTracks: UnifiedTrack[] = [],
  ): Promise<UnifiedTrack[]> {
    stopRadio();
    sourcePlaylistId.value = null;
    radio.value = { platform, session: '', loading: false, hasMore: true };

    let list = [...initialTracks];
    if (list.length === 0) {
      list = await fetchRadio({ reset: true });
      if (list.length === 0) {
        stopRadio();
        return [];
      }
    }
    // 刻意不经过 playQueue：那会清掉刚建立的电台状态（只有用户主动换歌单才该清）。
    queue.value = [...list];
    index.value = 0;
    pendingSeek = 0;
    currentTime.value = 0;
    duration.value = 0;
    await start();
    toast.success('私人电台已开始，快听完时会自动续歌');
    return list;
  }

  async function doRefill(force: boolean): Promise<number> {
    const state = radio.value;
    if (!state || roomControlsPlayback()) return 0;
    if (!force && Date.now() - radioRetryAt < RADIO_RETRY_MS) return 0;
    const items = await fetchRadio({ exclude: queue.value.map((item) => item.key) });
    if (!radio.value || radio.value.platform !== state.platform) return 0;

    const existing = new Set(queue.value.map((item) => item.key));
    const fresh = items.filter((item) => !existing.has(item.key));
    if (fresh.length > 0) {
      queue.value = [...queue.value, ...fresh];
      radioRetryAt = Date.now();
      // 之前已经播到队尾停下了：补歌到了就自动接上，不等用户再点一下。
      if (radioTailStopped) {
        radioTailStopped = false;
        pendingSeek = 0;
        currentTime.value = 0;
        duration.value = fresh[0]?.durationMs ? fresh[0].durationMs / 1000 : 0;
        await start();
      }
    } else {
      radioRetryAt = Date.now();
      console.warn('[sakura] 电台续播：这次没拿到新歌，稍后重试');
      if (Date.now() - radioErrorAt > 60_000) {
        radioErrorAt = Date.now();
        toast.error('电台这批没有新歌，稍后会自动重试；也可以点「下一首」立即再试');
      }
      // 停在队尾时 playing=false，音频事件和队列 watch 都不会再触发，
      // 光靠「稍后自动重试」根本等不来。这里显式排一次延时重试。
      if (index.value >= queue.value.length - 1) {
        setTimeout(() => {
          if (radio.value) void refillRadio(true);
        }, RADIO_RETRY_MS);
      }
    }
    return fresh.length;
  }

  /** 追加一批新歌；返回实际加进去的条数。在途时复用同一个请求，不重复打上游。 */
  async function refillRadio(force = false): Promise<number> {
    if (radioInFlight) return radioInFlight;
    const pending = doRefill(force);
    radioInFlight = pending;
    try {
      return await pending;
    } finally {
      if (radioInFlight === pending) radioInFlight = null;
    }
  }

  /** 最后一首开始播了才补下一批。 */
  function maybeRefill(): void {
    const state = radio.value;
    if (!state || state.loading || roomControlsPlayback()) return;
    if (Date.now() - radioRetryAt < RADIO_RETRY_MS) return;
    if (index.value < 0 || queue.value.length === 0) return;
    if (queue.value.length - 1 - index.value > RADIO_REFILL_AHEAD) return;
    radioRetryAt = Date.now();
    console.info(`[sakura] 电台续播触发：${state.platform}，队列剩 ${queue.value.length - 1 - index.value} 首`);
    void refillRadio(true);
  }

  watch(playing, (value) => {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = value ? 'playing' : 'paused';
    }
  });

  watch(
    () => [queue.value, index.value, radio.value] as const,
    () => persist(),
  );

  /** 正在听的电台平台被关掉时自动停掉，不续了。 */
  watch(
    () => usePreferencesStore().enabled,
    (enabled) => {
      const current = radio.value;
      if (current && enabled[current.platform] === false) {
        stopRadio();
      }
    },
    { deep: true },
  );

  /*
   * 队列/下标变化也检查一次续播：暂停在最后一首、跳歌、或 timeupdate 还没来时，
   * 光靠音频事件会漏掉触发。maybeRefill 自带冷却与在途去重，重复调用没有副作用。
   */
  watch([() => queue.value.length, () => index.value], () => maybeRefill());

  return {
    queue,
    index,
    playing,
    /**
     * 用户的播放意图（按没按过暂停）。
     *
     * 和 `playing` 的区别：`playing` 会被内部流程临时改（切歌时
     * `start()` 会先置 false 停掉本机声音），所以它不能用来判断
     * 「用户是不是暂停了」。多设备追加设备时需要后者。
     */
    intendsToPlay,
    loading,
    error,
    currentTime,
    duration,

    // 远端输出
    /** 当前接管播放的远端设备；null = 本机出声。多台时是一个设备组。 */
    remote,
    isRemote,
    attachRemote,
    detachRemote,
    /** 只停某一台（组里还有别的设备时用它，别整组停）。 */
    removeRemoteTarget,

    volume,
    muted,
    quality,
    actualQuality,
    trial,
    repeat,
    shuffle,
    mode,
    preferredPlatform,
    proxyOnly,
    routeMode,
    lyric,
    lyricLoading,
    usingDirect,
    /** 当前这首用的是不是一起听里对方提供的会员地址。 */
    usingShared,
    /** 当前这首用的是谁分享的会员（账号级共享）；null = 自己的账号。 */
    sharedBy,
    audioCache,
    /** 当前队列来源的本地歌单 id（null = 非本地歌单起播）；侧栏封面标记用。 */
    sourcePlaylistId,
    current,
    activeSource,
    progress,
    qualityNotice,
    playTrack,
    playQueue,
    playAt,
    next,
    prev,
    play,
    pause,
    toggle,
    seek,
    setVolume,
    setLocalVolumeOnly,
    setPlaybackRate,
    toggleMute,
    setMode,
    /** 房间期间暂停个人现场落盘（退出房间时恢复并写回一次）。 */
    setPersistencePaused,
    /** 房间里把「自然播完」交给服务端处理。 */
    setRoomEndedHook,
    /** 注入一起听会员共享的地址来源（传 null 收回）。 */
    setSharedSourceProvider,
    /** 沉浸式歌词页取 AnalyserNode（失败返回 null）。 */
    attachAnalyser,
    /** 逐帧级播放位置（歌词扫光用）。 */
    preciseTime,
    /** 外部（如 MiPlay WebCodecs）取底层 HTMLAudioElement。 */
    audioElement: ensureAudio,
    /**
     * 确保当前曲目的音频地址已经解析到 `<audio>.src`。
     *
     * 冷启动（应用刚起来、没播放过任何东西）时 `src` 是空的，而 MiPlay
     * 投送前要先拿到地址去解码编码。它自己的 `currentAudioSrc()` 直接读
     * `element.src`，读不到就报「当前没有可用的音频地址」——那时
     * `attachRemote` 里的解析逻辑还没机会跑（检查在投送之前）。
     *
     * 所以把解析单独暴露出来，让调用方在检查之前先调一次。
     * 返回解析后的地址；没有在放的歌、或解析失败时返回 undefined。
     */
    ensureAudioSource,
    /**
     * 只解析某一首的播放地址，不动播放器状态。
     *
     * 投送到局域网设备时用：设备要一条地址，但本机不该被这首顶掉。
     */
    resolveSourceFor,
    cycleMode,
    setQuality,
    setPreferredPlatform,
    setRouteMode,
    /** 某平台借会员的偏好（auto / shared / own）。 */
    vipShareModeOf,
    setVipShareMode,
    enqueue,
    playNext,
    removeFromQueue,
    removeFromQueueAt,
    clearQueue,
    /** 当前电台（null = 普通队列）；队列面板可据此显示「自动续播中」。 */
    radio,
    startRadio,
    stopRadio,
    refillRadio,
  };
});
