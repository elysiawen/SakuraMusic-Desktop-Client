import { ref, type Ref } from 'vue';
import type { Quality } from '@/api/types';
import { usePlayerStore } from '@/stores/player';
import { useRoomStore } from '@/stores/room';
import { useUiStore } from '@/stores/ui';
import type { NowPlayingCommand } from '@shared/ipc';
import type { NowPlayingOutputSnapshot, NowPlayingSnapshot } from './types';

/**
 * 投送 / 跟随的输出镜像。
 *
 * 弹出窗口是独立渲染进程，`player.remote`（带方法的输出对象）和 `devices`
 * store 都过不来。主窗口把结果算成纯数据随快照推过来，存在这里供
 * `OutputHub` 读取。
 *
 * 放模块级而不是 store 里：它只属于这个窗口，主窗口有自己的一份真实数据，
 * 塞进 pinia 反而会让人以为两个窗口共享同一份状态。
 */
const outputMirror = ref<NowPlayingOutputSnapshot | null>(null);

/** 给 `OutputHub` 的 `mirror` prop 用。 */
export function useNowPlayingOutputMirror(): Ref<NowPlayingOutputSnapshot | null> {
  return outputMirror;
}

/**
 * 弹出式播放窗口的「镜像桥」（弹出窗口侧）。
 *
 * 音频与真实播放器都留在主窗口：这里把 player store 改造成一面镜子——
 * 主窗口的快照（np:state）进来就刷状态，播放动作改成发命令（np:command）
 * 回主窗口执行。逐帧进度（preciseTime）在两次快照之间用本地时钟插值，
 * 逐字擦除才够顺；频谱（attachAnalyser）拿不到主窗口的音频图，返回 null
 * 让沉浸样式的可视化退化为模拟波形。
 */
export function initNowPlayingRemote(): void {
  const player = usePlayerStore();
  const room = useRoomStore();
  const ui = useUiStore();

  // 镜像 store 不落盘：localStorage 两个窗口共享，写下去会把主窗口的现场顶掉。
  player.setPersistencePaused(true);
  // 播放页组件以 `ui.lyricsOpen` 为显示门槛；镜像窗口里它恒为开。
  ui.lyricsOpen = true;

  /** 进度锚点：快照之间按本地时钟插值（见 preciseTime 覆写）。 */
  let anchorTime = 0;
  let anchorPlaying = false;
  let anchorAt = performance.now();

  /**
   * 插值上限（秒）。
   *
   * 快照 250ms 一拍，正常情况下两次之间只插 0.25 秒，用不到上限。
   * 这个值防的是「快照停了」——主窗口卡住、或投放时设备掉线，纯插值会
   * 一路跑飞，等下一拍快照回来又猛退一截，逐字扫光就是一顿一顿的。
   *
   * 主窗口推的 `time` 投放时已经是 `preciseTime()`（连续外推过的），
   * 所以这里只要盖住「两次快照之间」；给 2.5 秒足够兜住常见的抖动。
   */
  const EXTRAPOLATE_LIMIT = 2.5;
  /** 上一拍队列的指纹（指针 + 各曲 key）：没变就不换引用。 */
  let queueSig = '';
  /** 上一拍房间的指纹（房间码 + 成员展示字段）：没变就不换引用。 */
  let roomSig = '';

  function apply(raw: unknown): void {
    const snap = raw as NowPlayingSnapshot | null;
    if (!snap || typeof snap !== 'object') return;

    // 队列与歌词是对象：快照每 250ms 都是新实例，内容没变就别换引用，
    // 否则 computed 每拍失效一次，歌词还要反复重排。
    const nextSig = `${snap.index}|${snap.queue.map((item) => item.key).join(',')}`;
    if (nextSig !== queueSig) {
      queueSig = nextSig;
      // 队列整条镜像：播放列表面板能看能点，但点歌/删歌仍发命令回主窗口做。
      player.queue = snap.queue;
      player.index = snap.index;
    }
    player.preferredPlatform = snap.preferredPlatform;
    const lyric = player.lyric;
    if (
      lyric.lrc !== snap.lyric.lrc ||
      lyric.trans !== snap.lyric.trans ||
      lyric.roma !== snap.lyric.roma ||
      lyric.yrc !== snap.lyric.yrc ||
      lyric.qrc !== snap.lyric.qrc
    ) {
      player.lyric = snap.lyric;
    }
    player.lyricLoading = snap.lyricLoading;
    player.loading = snap.loading;
    player.playing = snap.playing;
    player.currentTime = snap.time;
    player.duration = snap.duration;
    player.repeat = snap.repeat;
    player.shuffle = snap.shuffle;
    player.volume = snap.volume;
    player.muted = snap.muted;
    player.quality = snap.quality;
    player.actualQuality = snap.actualQuality;
    player.usingDirect = snap.usingDirect;
    player.usingShared = snap.usingShared;
    player.audioCache = snap.audioCache;
    // 直接写 ref、不走 setNowPlayingMode：回声快照不该再发一遍换样式命令。
    ui.nowPlayingMode = snap.nowPlayingMode;

    // 房间镜像：顶部「一起听」徽标与悬浮窗只要成员和时长。
    // 时长是主窗口推演好的整秒，这里别开 togetherCounting——本窗口没有服务端
    // 时钟锚点，togetherRunning 会把 1970 年以来的时间全算进去。
    const nextRoomSig = `${snap.room.code}|${snap.room.spectating}|${snap.room.members
      .map((item) => `${item.userId}:${item.nickname}:${item.deviceName}:${item.online}:${item.avatar}`)
      .join(',')}`;
    if (nextRoomSig !== roomSig) {
      roomSig = nextRoomSig;
      room.code = snap.room.code;
      room.members = snap.room.members;
      room.spectating = snap.room.spectating;
    }
    room.togetherSeconds = snap.room.togetherSeconds;
    room.togetherSessionSeconds = snap.room.togetherSessionSeconds;

    /*
     * 会员借用请求。
     *
     * 数据来自 `snap.output.shareRequests`（主窗口算好的），不是自己从
     * `members` 推——`entitlementRequestsForMe` 依赖 `myUserId`，而那是从
     * `mine` / `me` 标记来的，那些标记服务端只按收件方填，本窗口算不出来。
     *
     * 写回 `room.entitlement.pending` 是为了让一起听页面的那套派生值
     * 在弹窗里也能用（`room.partner` 之类的文案要从这里取）。
     */
    const prevPending = room.entitlement.pending;
    const nextPending = {
      netease: snap.output.shareRequests.find((item) => item.platform === 'netease') ?? null,
      qq: snap.output.shareRequests.find((item) => item.platform === 'qq') ?? null,
    };
    const changed =
      prevPending.netease?.requestedBy !== nextPending.netease?.requestedBy ||
      prevPending.qq?.requestedBy !== nextPending.qq?.requestedBy;
    if (changed) {
      room.entitlement = { active: room.entitlement.active, pending: nextPending };
    }

    /*
     * 播放状态与循环模式。
     *
     * 座位上的播放页把它们指向房间而不是本地播放器（见 `useTrack` 的
     * `shownPlaying` / `currentMode`），所以这两个字段必须跟着快照走，
     * 否则弹窗里的播放/暂停图标和模式图标会停在默认值上。
     *
     * `room.playing` 是从 `playback` 派生的 computed，只能通过给 `playback`
     * 赋值来更新。这里造一个最小对象：播放页只用 `playing` 和 `mode`，
     * 房间的曲目信息走 `player` 那条线，不需要在这里重复一份。
     */
    const prevPlayback = room.playback;
    if (
      !prevPlayback ||
      prevPlayback.playing !== snap.room.playing ||
      prevPlayback.mode !== snap.room.mode
    ) {
      room.playback = {
        index: prevPlayback?.index ?? 0,
        playing: snap.room.playing,
        position: prevPlayback?.position ?? 0,
        positionAt: prevPlayback?.positionAt ?? 0,
        duration: prevPlayback?.duration ?? 0,
        track: prevPlayback?.track ?? null,
        mode: snap.room.mode,
      };
    }

    /*
     * 输出镜像。
     *
     * 内容没变就不换引用：每 250ms 一拍都是新对象，直接赋值会让
     * `OutputHub` 的 computed 每拍失效一次。
     */
    const next = snap.output;
    if (next) {
      const prev = outputMirror.value;
      /*
       * 比对要覆盖**所有**字段。漏掉哪一个，那个字段就永远停在首次快照的
       * 值上——会员请求就是这么漏掉的：它后来才有值，但比较里没它，
       * 引用一直不换，`shareRequests` 就永远是那个空数组。
       */
      const sameRequests =
        prev !== null &&
        prev.shareRequests?.length === next.shareRequests?.length &&
        (next.shareRequests ?? []).every((item, i) => {
          const before = prev.shareRequests?.[i];
          return (
            before?.platform === item.platform && before?.requestedBy === item.requestedBy
          );
        });

      if (
        !prev ||
        !sameRequests ||
        prev.cast.length !== next.cast.length ||
        prev.followers.length !== next.followers.length ||
        prev.following?.id !== next.following?.id ||
        prev.cast.some(
          (item, i) =>
            item.id !== next.cast[i]?.id ||
            item.label !== next.cast[i]?.label ||
            /*
             * `mode` 必须比：同一台设备从「跟随」切成「单次」（或反过来）
             * 时 id 和名字都不变，只比这两个字段的话镜像不换引用，
             * 弹窗那边会一直按旧语义分组显示。
             *
             * `title` 同理：单次投送换一首歌时名字不变、歌名变了。
             */
            item.mode !== next.cast[i]?.mode ||
            item.title !== next.cast[i]?.title,
        ) ||
        prev.followers.some(
          (item, i) => item.id !== next.followers[i]?.id || item.label !== next.followers[i]?.label,
        )
      ) {
        outputMirror.value = next;
      }
    }

    /*
     * 锚点更新：播放中不让位置回退。
     *
     * 投放时 `snap.time` 来自设备轮询，两次采样之间弹窗已经按本地时钟插值
     * 走了一段。新采样若因为网络延迟比插值值落后，直接赋值会让画面往回跳
     * 一下——这正是「一卡一卡」的另一半原因。
     *
     * 所以播放中取两者较靠前的那个，但仍夹在「采样值 + 一个插值窗口」内，
     * 避免插值跑太远时收不回来。
     *
     * 暂停、切歌、拖进度不走这条：那几种情况本来就该直接对齐采样值。
     */
    const now = performance.now();
    const wasPlaying = anchorPlaying;
    if (wasPlaying && snap.playing) {
      const projected = anchorTime + (now - anchorAt) / 1000;
      anchorTime = Math.min(Math.max(projected, snap.time), snap.time + EXTRAPOLATE_LIMIT);
    } else {
      anchorTime = snap.time;
    }
    anchorPlaying = snap.playing;
    anchorAt = now;
  }

  function send(command: NowPlayingCommand): void {
    window.sakura.nowPlaying.sendCommand(command);
  }

  /* ---- 播放动作「出嘴不出手」：本地只改镜子观感，真实动作发回主窗口 ---- */

  player.toggle = (): void => {
    anchorPlaying = !anchorPlaying;
    anchorAt = performance.now();
    player.playing = anchorPlaying;
    send({ type: 'toggle' });
  };

  player.play = (): void => {
    anchorPlaying = true;
    anchorAt = performance.now();
    player.playing = true;
    send({ type: 'play' });
  };

  player.pause = (): void => {
    anchorPlaying = false;
    anchorAt = performance.now();
    player.playing = false;
    send({ type: 'pause' });
  };

  player.next = async (): Promise<void> => {
    anchorTime = 0;
    anchorAt = performance.now();
    send({ type: 'next' });
  };

  player.prev = async (): Promise<void> => {
    anchorTime = 0;
    anchorAt = performance.now();
    send({ type: 'prev' });
  };

  player.seek = (seconds: number): void => {
    anchorTime = seconds;
    anchorAt = performance.now();
    player.currentTime = seconds;
    send({ type: 'seek', seconds });
  };

  player.setVolume = (value: number): void => {
    player.volume = Math.min(1, Math.max(0, value));
    send({ type: 'setVolume', value });
  };

  player.toggleMute = (): void => {
    player.muted = !player.muted;
    send({ type: 'toggleMute' });
  };

  player.cycleMode = (): void => {
    send({ type: 'cycleMode' });
  };

  player.setQuality = async (quality: Quality): Promise<void> => {
    send({ type: 'setQuality', quality });
  };

  player.playAt = async (at: number): Promise<void> => {
    player.index = at;
    player.playing = true;
    anchorTime = 0;
    anchorPlaying = true;
    anchorAt = performance.now();
    send({ type: 'playAt', index: at });
  };

  player.removeFromQueueAt = (at: number): void => {
    send({ type: 'removeFromQueueAt', index: at });
  };

  player.clearQueue = (): void => {
    send({ type: 'clearQueue' });
  };

  player.preciseTime = (): number => {
    const elapsed = anchorPlaying ? (performance.now() - anchorAt) / 1000 : 0;
    // 夹住插值量：快照断流时不会越推越远。
    const base = anchorTime + Math.min(elapsed, EXTRAPOLATE_LIMIT);
    return player.duration > 0 ? Math.min(Math.max(base, 0), player.duration) : Math.max(base, 0);
  };

  player.attachAnalyser = (): AnalyserNode | null => null;

  /* ---- 一起听的播放动作同样「出嘴不出手」 ----
   *
   * 座位在本窗口时，`useTransport` 走的是 `room.*` 而不是 `player.*`：
   * 房间的播放由服务端权威维护，得发回主窗口让它去调接口。
   *
   * 这几个方法原先没被覆写，于是弹窗里点切歌 / 暂停会去调这个进程里那份
   * 没建立连接的 room store——请求发不出去，按钮就成了死键。
   */

  room.toggle = (): void => {
    anchorPlaying = !anchorPlaying;
    anchorAt = performance.now();
    player.playing = anchorPlaying;
    send({ type: 'toggle' });
  };

  room.next = (): void => {
    anchorTime = 0;
    anchorAt = performance.now();
    send({ type: 'next' });
  };

  room.prev = (): void => {
    anchorTime = 0;
    anchorAt = performance.now();
    send({ type: 'prev' });
  };

  room.seek = (seconds: number): void => {
    anchorTime = seconds;
    anchorAt = performance.now();
    player.currentTime = seconds;
    send({ type: 'seek', seconds });
  };

  room.cycleMode = (): void => {
    send({ type: 'cycleMode' });
  };

  room.playAt = (at: number): void => {
    player.index = at;
    anchorTime = 0;
    anchorPlaying = true;
    anchorAt = performance.now();
    send({ type: 'playAt', index: at });
  };

  room.removeAt = (at: number): void => {
    send({ type: 'removeFromQueueAt', index: at });
  };

  /* ---- 壳层 UI：换样式同步回主窗口；「收起」（封面点击 / Esc）就是关掉自己 ----
   * 左上角的「缩回播放器」按钮不走这里：它发 popIn 命令（见 NowPlayingTopActions）。 */

  ui.setNowPlayingMode = (mode: string): void => {
    ui.nowPlayingMode = mode;
    send({ type: 'setNowPlayingMode', mode });
  };

  const closeSelf = (): void => {
    void window.sakura.nowPlaying.closeWindow();
  };
  ui.closeLyrics = closeSelf;
  ui.toggleLyrics = closeSelf;

  // 歌手/专辑链接由 NowPlayingWindow 根元素在捕获阶段直接交给主窗口。
  // 本窗口的 router 有 async beforeEach（首次要 await auth.initialize()），
  // 走路由再等 afterEach 会晚于关窗；而且这里点链接本来就不该关窗。
  // 那一段只负责「跳转」，不碰这里的「收起」逻辑。

  // 挂载即补齐：晚于主窗口首拍才加载出来也不丢，之后持续吃快照。
  void window.sakura.nowPlaying.getState().then(apply);
  window.sakura.nowPlaying.onState(apply);
}
