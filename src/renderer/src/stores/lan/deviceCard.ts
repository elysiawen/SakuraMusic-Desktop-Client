import { computed } from 'vue';
import { usePlayerStore } from '@/stores/player';
import { createSliderDraft, throttleTrailing } from '@/utils/sliderDraft';

/**
 * 局域网设备卡片的公共逻辑。
 *
 * 为什么要有这一层：DLNA 和 MiPlay 的卡片长得一样、行为也一样
 * （点投放 → 接管播放器 → 拖进度 / 拖音量 → 退出投放），差异只在
 * 「字段叫什么、单位是什么、状态词汇有哪些」。把两张卡片里那二十几个
 * 同名 computed / handler 抽到这里，卡片本身只留模板和一份十几行的
 * adapter 映射；加新协议时不用再抄一遍。
 *
 * adapter 用**工厂函数**而不是快照对象：每个 computed 都在自己的求值里
 * 调一次 `adapter()`，读到的是 store 当前的 ref，依赖收集和直接写
 * `store.xxx` 完全一样。传快照对象则会在第一次渲染时就冻住。
 */

/** 设备侧状态里卡片用得到的部分。两个协议的字段名已经对齐，值域由 adapter 归一。 */
export interface LanCardSnapshot {
  state: string;
  positionSeconds: number;
  durationSeconds: number;
  hasMedia: boolean;
  title: string;
  artist: string;
  album: string;
}

/** 本地记下的「正在投送哪首」。 */
export interface LanCastingTrack {
  title: string;
  artists: string;
  cover: string | null;
  /**
   * 这首歌有多长（毫秒）。
   *
   * 卡片自己画进度条时用它兜底：不少渲染器对**流地址**（而不是文件）
   * 不报总时长，`GetPositionInfo` 的 `trackDuration` 一直是 `00:00:00`。
   * 照着设备报的走，滑杆的 `max` 就是 0，整条进度条等于不存在 ——
   * 而这首歌多长我们本来就知道。
   */
  durationMs?: number;
}

/** 一个协议要告诉卡片的全部信息。 */
export interface LanCardAdapter {
  /** 设备 id。 */
  id: string;
  /**
   * 当前正在投放的全部设备 id。
   *
   * 是数组而不是单个 id：多设备投放时会有好几台同时是「投放中」，
   * 卡片要靠它判断自己是不是其中一台。
   */
  activeIds: readonly string[];
  /** 设备侧状态快照；没投过就是 null。 */
  snapshot: LanCardSnapshot | null;
  /** 本地记下的曲目；没在投就是 null。 */
  castingTrack: LanCastingTrack | null;
  /** 音量 0–100；null = 没读到（不能当成 0）。 */
  volume: number | null;
  muted: boolean;
  /**
   * 这台设备正在投送中（请求还没回来）。
   *
   * 和 `isActive` 不是一回事：`isActive` 是「会话已建立、正在放」，
   * 这个只覆盖「点了投放、还在连」的那几秒。界面靠它把按钮切成
   * 「投送中」并禁用，防止用户以为没反应反复点。
   *
   * 按设备判断而不是全局：多设备投放时点了 A 不该让 B 的按钮也禁用。
   */
  casting: boolean;
  /** 上一次投送走的是直连还是代理。 */
  lastRoute: 'direct' | 'proxy' | null;
  /** 设备自己报的封面，用于「没在投这台」时的兜底。 */
  stateCover: string | null;

  /**
   * 状态层面像不像「收到流却没播」。
   *
   * 判定不能统一，所以交给各协议：
   * - DLNA 要求进度 > 0，用来排除刚投送的头一两秒（那时状态本来就是
   *   `STOPPED`，一律当卡住会让正常投放闪一下「未播放」）；
   * - MiPlay 不能这么判——它起播失败时进度一直是 0，加了那个条件就
   *   永远提示不出「格式不支持」。
   */
  looksStalled: boolean;

  castCurrent: () => unknown;
  toggle: () => unknown;
  seek: (seconds: number) => unknown;
  /** 0–100。 */
  setVolume: (value: number) => unknown;
  setMuted: (muted: boolean) => unknown;
  release: () => unknown;
  /** 第一次碰滑杆时才读音量（有些设备不会随状态一起报音量）。 */
  readVolume?: () => unknown;
}

/** 传输状态 → 中文。两个协议是同一套词汇，MiPlay 只是不会报 `TRANSITIONING`。 */
function describeState(state: string): string {
  switch (state) {
    case 'PLAYING':
      return '播放中';
    case 'PAUSED_PLAYBACK':
      return '已暂停';
    case 'TRANSITIONING':
      return '缓冲中';
    case 'NO_MEDIA_PRESENT':
      return '空闲';
    case 'STOPPED':
      return '已停止';
    default:
      return state;
  }
}

export function useLanDeviceCard(adapter: () => LanCardAdapter) {
  const player = usePlayerStore();

  /**
   * 这台设备是否在「正在投放的那一组」里。
   *
   * 不能拿 `activeId === id` 判：多设备投放时同时有好几台在放，
   * 而且接管播放器时 `player.remote.id` 是合成值（`fanout:a+b`），
   * 拿它和单台 id 比永远不相等。统一走 `targets` 判断。
   */
  const isActive = computed(() => {
    const current = adapter();
    return current.activeIds.includes(current.id);
  });

  const state = computed(() => adapter().snapshot);

  const playing = computed(() => isActive.value && state.value?.state === 'PLAYING');

  /**
   * 这首歌的总时长（秒）：优先信设备，设备不报就用本地记下的。
   *
   * 为什么需要兜底：DLNA 给设备的是**流地址**，不少渲染器对流的
   * `trackDuration` 一律回 `00:00:00`，`nrTracks` 也可能是 0。照设备报的
   * 走，进度条的 `max` 就是 0 —— 看起来像「这张卡根本没有进度条」。
   * 而我们刚把哪首歌、多长投过去，本地是记着的。
   *
   * **但设备报的时长要能对上本地这首才采信。**
   *
   * 刚 `SetAVTransportURI` / `SetMediaInfo` 的头一两轮，设备常常还在报
   * **上一首**的时长（`RelTime` / `TrackDuration` 都没来得及归零）。
   * 无条件信它，卡片上就会出现「投的是 3:17 这首，进度条总长却是 3:34」
   * ——正好是上一首（或者接管模式下桌面端正在放的那首）的长度。
   *
   * 判据用「和本地记录差得不多」：两者本来就该是同一首歌，差个几秒
   * 是元数据不准（本地导入的 FLAC、上游给的近似值），差一大截就只能是
   * 别人的时长。容忍度取 `max(5s, 10%)`——长曲的元数据偏差本来就更宽。
   */
  const totalSeconds = computed(() => {
    const local = (adapter().castingTrack?.durationMs ?? 0) / 1000;
    const reported = state.value?.durationSeconds ?? 0;
    if (reported > 0 && (local <= 0 || Math.abs(reported - local) <= Math.max(5, local * 0.1))) {
      return reported;
    }
    if (local > 0) return local;
    return reported > 0 ? reported : 0;
  });

  /**
   * 这台设备是否正在接管本机播放器。
   *
   * 接管期间控制权归 `player`，卡片只负责转达——否则卡片和底栏
   * 各改各的，两边显示会对不上。
   *
   * 用 `targets` 判断而不是 `id`：多台设备合成一个输出时，
   * `remote.id` 是 `fanout:a+b` 这样的合成值，和单台 id 永远不相等，
   * 拿它比会让「接管中」的卡片以为自己是空闲的。
   */
  function ownedByPlayer(): boolean {
    return player.remote?.targets.includes(adapter().id) === true;
  }

  /**
   * 卡片上要不要显示播放进度。
   *
   * 三条缺一不可：
   *
   * 1. 设备得是正在投的那台；
   * 2. 它得真的挂着媒体、且报得出时长（否则滑杆是 0/0 的死控件）；
   * 3. **它不能正在接管本机播放器**。
   *
   * 第 3 条是重点。投放到局域网设备之后，这台设备就是「跟着客户端一起放」：
   * 播什么、放到哪，都由 `player` 说了算，底栏那条进度条已经在显示它。
   * 卡片再放一条就是把同一份数据画两遍——而且两个滑杆由不同来源驱动
   * （底栏跟本机时钟、卡片跟设备轮询），慢半拍的时候两边会差几百毫秒，
   * 用户看到两条进度不一致，只会以为投放出了问题。
   *
   * 同账号设备那边早就是这个规矩：房间里的座位卡不显示进度滑杆，
   * 本机卡片只留一条只读条（真正的拖动在底栏）。局域网卡片跟上同一套。
   *
   * 隐藏进度不影响音量：音量是**设备自己**的属性，底栏没有，得留在卡片上。
   *
   * 条件里的「有没有媒体」也不全信设备：`nrTracks` 报 0 的渲染器不少
   * （尤其是流地址）。本地记着刚投过去的那首，就说明有媒体。
   */
  const showProgress = computed(() => {
    if (ownedByPlayer() || !isActive.value) return false;
    const known = adapter().castingTrack !== null;
    return (state.value?.hasMedia === true || known) && totalSeconds.value > 0;
  });

  /**
   * 这台设备的投送方式：`follow` 跟着本机放、`single` 只放投过来的那一首。
   *
   * 两条路在界面上必须能一眼分开，因为「断开」的后果不一样：
   * 跟随的那台断开是**声音收回本机**，单次的那台断开只是**让它停下**
   * （本机本来就在放自己的歌）。
   *
   * 判据是「它在不在 `player.remote.targets` 里」——跟随 = 它是本机
   * 播放器的输出端；在 `activeIds` 里却不在 `remote` 里，就只可能是
   * 独立播放（曲目右键投送）。
   */
  const mode = computed<'follow' | 'single' | null>(() => {
    if (!isActive.value) return null;
    return ownedByPlayer() ? 'follow' : 'single';
  });

  /**
   * 拖动中的草稿值。
   *
   * 两个滑杆都由轮询结果驱动。如果不做草稿，用户按住滑块时会被下一轮
   * `:value` 更新拉回去——手感像「拖不动」。
   *
   * 草稿现在由 `createSliderDraft` 管，**松手后还会再按住一会儿**，
   * 直到设备报回的值追上它。早期版本松手立刻清空草稿，于是设备还没
   * 处理完定位请求时，滑杆先弹回旧值、等轮询追上来再弹到新值——
   * 用户看到的就是「来回跳」。
   */
  const seek = createSliderDraft(() => state.value?.positionSeconds ?? 0, {
    holdMs: 1500,
    tolerance: 2,
  });

  const volume = createSliderDraft(() => adapter().volume ?? 0, {
    holdMs: 1200,
    // 音量是 0–100 的整数刻度，差 1 就算跟上了。
    tolerance: 1,
  });

  const seekValue = seek.shown;
  const volumeValue = volume.shown;

  /**
   * 音量读数。
   *
   * 拖动时跟着草稿走（否则数字比滑杆慢一拍），没读到显示破折号
   * 而不是假装 0。
   */
  const volumeLabel = computed(() =>
    volume.draft.value !== null ? volume.draft.value : (adapter().volume ?? '—'),
  );

  function percentOf(value: number, total: number): number {
    if (!Number.isFinite(value) || !Number.isFinite(total) || total <= 0) return 0;
    return Math.min(100, Math.max(0, (value / total) * 100));
  }

  /**
   * 音量下发的节流器。
   *
   * 音量必须边拖边生效（否则用户拖到一半听不出变化），所以不能像进度那样
   * 只在松手时下发。但也不能每个 `input` 都发——一次拖动几十个事件，
   * 远端设备会被打爆，多台一起放时还要乘以台数。
   *
   * 120ms 是「听起来连贯」和「别打爆设备」之间的折中：大约每秒 8 次，
   * 人耳感知不到台阶，而电视的 SOAP 处理完全跟得上。
   */
  const volumeSend = throttleTrailing((value: number) => {
    /*
     * 卡片上的音量滑杆永远只调**这台设备自己**，不广播到整组。
     *
     * 多设备投放时用户可能希望：电视小声、音箱大声——各调各的。
     * 全局音量（整组一起调）走主播放器底栏的滑杆，那里会触发
     * player.setVolume → fanout.broadcast。卡片滑杆只管自己。
     *
     * adapter().setVolume 天然就是 per-device 的（接受 id 参数）。
     */
    void adapter().setVolume(value);
  }, 120);

  const seekPercent = computed(() => percentOf(seekValue.value, totalSeconds.value));

  /** 投送中、设备报了卡住、且本地记着曲目：多半是容器不支持。 */
  const stalled = computed(() => {
    const current = adapter();
    if (!current.activeIds.includes(current.id) || current.castingTrack === null) return false;
    return current.looksStalled;
  });

  const title = computed(() => {
    const current = adapter();
    if (current.activeIds.includes(current.id) && current.castingTrack) {
      return current.castingTrack.title;
    }
    return state.value?.title || '';
  });

  const artists = computed(() => {
    const current = adapter();
    if (current.activeIds.includes(current.id) && current.castingTrack) {
      return current.castingTrack.artists;
    }
    return state.value?.artist || '';
  });

  const album = computed(() => (isActive.value ? state.value?.album || '' : ''));

  const cover = computed(() => {
    const current = adapter();
    if (current.activeIds.includes(current.id) && current.castingTrack?.cover) {
      return current.castingTrack.cover;
    }
    return current.stateCover;
  });

  const statusText = computed(() => {
    if (stalled.value) return '未播放';
    const current = state.value;
    if (!current) return '空闲';
    return describeState(current.state);
  });

  const muted = computed(() => adapter().muted);
  const casting = computed(() => adapter().casting);
  const lastRoute = computed(() => adapter().lastRoute);

  function formatClock(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const total = Math.floor(seconds);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  /**
   * 拖动进度：只记草稿，**不下发**。
   *
   * 早期版本每收到一个 `input` 就调一次 seek。一次拖动会发几十个事件，
   * 等于让电视连着做几十次定位 + 重新缓冲，位置反而更乱，跳得更凶。
   * 现在拖动期间只更新界面，松手才下发一次。
   */
  function onSeekInput(event: Event): void {
    seek.drag(Number((event.target as HTMLInputElement).value));
  }

  /**
   * 松手：下发定位，并继续按住草稿等设备跟上。
   *
   * 接管期间交给 `player`：它才是「播什么」的唯一真相，卡片直接改设备
   * 会让底栏停在旧值上。拖动本身仍然要生效——用户拖的是设备的播放位置。
   */
  function onSeekCommit(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (!Number.isFinite(value)) {
      seek.cancel();
      return;
    }

    seek.release(value);
    if (ownedByPlayer()) player.seek(value);
    else void adapter().seek(value);
  }

  /** 拖动音量：只记草稿，下发走节流（音量要边拖边生效）。 */
  function onVolumeInput(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (!Number.isFinite(value)) return;

    volume.drag(value);
    volumeSend.call(value);
  }
  function onVolumeCommit(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (!Number.isFinite(value)) {
      volume.cancel();
      return;
    }

    // 松手时把最终值立刻落地，不等节流的下一个窗口。
    volume.release(value);
    volumeSend.call(value);
    volumeSend.flush();
  }

  /**
   * 第一次碰到滑杆时才去读真实音量。
   *
   * 不在挂载时读：面板里可能有十几台设备，一进页面就发一轮请求太吵。
   */
  function onVolumePointerDown(): void {
    const current = adapter();
    if (current.volume === null) void current.readVolume?.();
  }

  /** 播放 / 暂停：接管期间走 player，保证底栏与卡片同步。 */
  function onToggle(): void {
    if (ownedByPlayer()) player.toggle();
    else void adapter().toggle();
  }

  function castCurrent(): void {
    void adapter().castCurrent();
  }

  /**
   * 卡片上那个电源键：**只停这一台**。
   *
   * 不是「退出投放」——多台一起放的时候，用户点某张卡片的电源，
   * 意图显然只是让这台停下，其它几台该继续放。整组收回本机是底栏
   * 那个 chip 的事（`detachRemote`）。
   */
  function release(): void {
    if (ownedByPlayer()) {
      void player.removeRemoteTarget(adapter().id);
      return;
    }
    void adapter().release();
  }

  function setMuted(next: boolean): void {
    void adapter().setMuted(next);
  }

  return {
    isActive,
    state,
    playing,
    /** 投送方式：`follow` / `single` / 没在投为 null。 */
    mode,
    showProgress,
    seekValue,
    /** 这首歌的总时长（秒）。设备不报时用本地记下的曲目时长兜底。 */
    totalSeconds,
    volumeValue,
    volumeLabel,
    seekPercent,
    stalled,
    title,
    artists,
    album,
    cover,
    statusText,
    muted,
    casting,
    lastRoute,
    formatClock,
    onSeekInput,
    onSeekCommit,
    onVolumeInput,
    onVolumeCommit,
    onVolumePointerDown,
    onToggle,
    castCurrent,
    release,
    setMuted,
  };
}
