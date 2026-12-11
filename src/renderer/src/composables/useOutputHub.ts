import { computed, onBeforeUnmount, ref, watch, type ComputedRef } from 'vue';
import { useRouter } from 'vue-router';
import type { NowPlayingOutputSnapshot } from '@/nowPlaying/types';
import { useDevicesStore } from '@/stores/devices';
import { useRoomStore } from '@/stores/room';
import { useCastSessions } from '@/composables/useCastSessions';
import type { NowPlayingCommand } from '@shared/ipc';

/**
 * 顶栏那颗「正在发生的事」胶囊的全部状态与动作。
 *
 * 两处用到它，行为必须完全一致，所以逻辑只写这一份：
 *
 * - 主窗口顶栏（`TitleBar` → `OutputHub`）
 * - 全屏播放页左上角（`TopActions` → `OutputHub`，深色舞台样式）
 *
 * 四类状态，因为它们回答的是同一个问题——「声音现在还在别处吗」：
 *
 * - **投送**：本机的声音送去了局域网设备（DLNA / MiPlay，对端不用装客户端）
 * - **我在跟随**：本机在镜像同账号另一台设备的播放
 * - **跟随我**：同账号的另一台设备在镜像本机的播放
 * - **一起听**：和另一个人在同一个房间里同步播放
 *
 * 前三类是 `devices` store 的「同账号设备同步」，最后一个是 `room` store
 * 的房间（两个人各自坐在自己机器上听），两套东西互不相干。
 *
 * 可以同时存在，所以不是互斥开关，而是一组条目。
 */
/**
 * @param mirror 弹出式播放窗口传进来的输出镜像。
 *
 * 那个窗口是独立渲染进程，`player.remote`（带方法的输出对象）和 `devices`
 * store 都过不去，主窗口把结果算成纯数据推过来。传了就用它，没传就读本进程
 * 的 store——主窗口和覆盖层播放页都是后者。
 * @param autoSuppressed 为真时不自动弹出会员请求的悬浮窗。
 *
 * 顶栏和全屏播放页各挂了一个 `OutputHub`，两边读的是同一份请求，
 * 不压就会同时弹两个框。全屏播放页打开时由顶栏让位（它被盖住了）。
 */
export function useOutputHub(
  mirror?: ComputedRef<NowPlayingOutputSnapshot | null>,
  autoSuppressed?: ComputedRef<boolean>,
) {
  const devices = useDevicesStore();
  const room = useRoomStore();
  const router = useRouter();
  /** 跟随 + 单次两条投送路的统一清单，见 `useCastSessions`。 */
  const cast = useCastSessions();

  /**
   * 自己是不是弹出窗口那一侧。
   *
   * 判据是「传没传 mirror」，不是「mirror 有没有值」：快照还没到的首帧里
   * 值是 null，但这时它仍然是弹窗，断开动作照样要发回主窗口。
   */
  const isMirror = mirror !== undefined;

  /* ---------------- 投送 ---------------- */

  /**
   * 正在投送的设备。
   *
   * **两类都在里面**：`follow` 是设备成为本机播放器的输出端（设备页点「投放」），
   * `single` 是曲目右键「投送到设备」——设备只放那一首，播放器不参与。
   *
   * 单次投送以前完全不在胶囊里：它不经过 `player.remote`，胶囊只读那个，
   * 于是用户投完一首歌，除了设备卡片上多一条进度条之外毫无提示，
   * 也找不到「退出投送」的入口。
   *
   * 弹窗里读镜像：那个进程没有真实输出，`player.remote` 和两个局域网
   * store 都是空的，只能吃主窗口算好的结果。
   */
  const castTargets = computed(() => {
    const mirrored = mirror?.value;
    if (mirrored) {
      return mirrored.cast.map((item) => ({
        key: `${item.mode}:${item.id}`,
        id: item.id,
        label: item.label,
        mode: item.mode,
        source: item.source ?? '',
        title: item.title ?? '',
      }));
    }
    return cast.sessions.value;
  });

  /** 跟着本机放的那几台。 */
  const followTargets = computed(() =>
    castTargets.value.filter((item) => item.mode === 'follow'),
  );
  /** 只放投过来那一首的那几台。 */
  const singleTargets = computed(() =>
    castTargets.value.filter((item) => item.mode === 'single'),
  );

  /* ---------------- 同账号设备同步 ---------------- */

  /** 本机正在跟随的那台设备。 */
  const followingDevice = computed(() => {
    const mirrored = mirror?.value;
    if (mirrored) return mirrored.following;

    const id = devices.following;
    if (!id) return null;
    const device = devices.devices.find((item) => item.deviceId === id);
    return { id, label: device?.name ?? '另一台设备' };
  });

  /**
   * 正在跟随本机的设备。
   *
   * 判据是对端上报的状态里 `following === 本机 id`——每台设备都会把
   * 「我在跟着谁」写进自己的广播，所以这里读到的就是对方亲口说的。
   *
   * 离线的不列：它连不上，写在这里只会让人以为还在同步。
   */
  const followers = computed<{ id: string; label: string }[]>(() => {
    const mirrored = mirror?.value;
    if (mirrored) return mirrored.followers;

    // 没连上时 selfId 是空串，`following === ''` 会误匹配，先挡掉。
    if (!devices.selfId) return [];
    return devices.others
      .filter((device) => device.online && device.state?.following === devices.selfId)
      .map((device) => ({ id: device.deviceId, label: device.name }));
  });

  /* ---------------- 一起听 ---------------- */

  /**
   * 一起听徽标的显示条件：**占着席位**才算。
   *
   * 旁观设备上播放归自己，房间只是「显示出来」，不该在顶栏冒充
   * 「本机在和大家一起听」。
   */
  const inRoom = computed(() => room.seatActive);

  const partnerOnline = computed(() => room.partner?.online === true);

  /**
   * 等我点头的会员借用请求：对方想用我的会员。
   *
   * 这类和其他几条性质不同——它们只是「状态」，这个需要用户**动手**。
   * 原先只有一起听页面里才有确认入口，不进去就看不见，请求就一直挂着。
   *
   * 弹窗里必须读镜像：`entitlementRequestsForMe` 依赖 `myUserId`，而它是由
   * `members` 里 `mine` / `me` 那两条推出来的——那些标记是服务端**按收件方**
   * 填的，只有主窗口那份准确。弹窗里算不出来，直接吃主窗口算好的结果。
   */
  const shareRequests = computed(() => {
    const mirrored = mirror?.value;
    // `?? []` 兜底：快照可能来自还没带这个字段的旧版主窗口。
    if (mirrored) return mirrored.shareRequests ?? [];
    return room.entitlementRequestsForMe;
  });

  /** 平台显示名，和一起听页面同一套写法。 */
  const PLATFORM_LABEL: Record<'netease' | 'qq', string> = {
    netease: '网易云音乐',
    qq: 'QQ 音乐',
  };

  /** 同意对方借用本机会员。 */
  function acceptShare(platform: 'netease' | 'qq'): void {
    if (isMirror) {
      sendCommand({ type: 'ackShare', platform, accept: true });
      return;
    }
    room.ackEntitlement(platform, true);
  }

  /**
   * 点「同意」：先弹确认框，别直接答应。
   *
   * 借出去的是自己的会员账号，可能被平台限制；一起听页面里一直是这么做的
   * （`shareConfirm`），顶栏这条通知不能因为路径短就跳过这一步。
   */
  const shareConfirm = ref<'netease' | 'qq' | null>(null);

  function askShare(platform: 'netease' | 'qq'): void {
    shareConfirm.value = platform;
  }

  /** 确认框里点了「同意共享」。 */
  function confirmShare(): void {
    const platform = shareConfirm.value;
    shareConfirm.value = null;
    if (platform) acceptShare(platform);
  }

  /** 确认框里点了「取消」。 */
  function cancelShare(): void {
    shareConfirm.value = null;
  }

  /** 拒绝。 */
  function rejectShare(platform: 'netease' | 'qq'): void {
    if (isMirror) {
      sendCommand({ type: 'ackShare', platform, accept: false });
      return;
    }
    room.ackEntitlement(platform, false);
  }

  /** 头像取昵称首字兜底（对方没设置头像时）。 */
  function initial(nickname: string): string {
    return nickname.trim().slice(0, 1) || '友';
  }

  /**
   * 秒 → 「30 分钟」/「7 小时 11 分钟」。
   *
   * 这是悬浮窗里的时长口径，不是播放进度那种 0:30，所以单独一个函数。
   */
  function formatSpan(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    if (total < 60) return '不到 1 分钟';
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (hours === 0) return `${minutes} 分钟`;
    return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
  }

  /** 悬浮窗里的两段时长：本次 / 累计，悬停期间每秒跟一下。 */
  const roomTick = ref(0);
  const tipSession = computed(() => {
    void roomTick.value;
    return formatSpan(room.togetherSessionLive());
  });
  const tipTotal = computed(() => {
    void roomTick.value;
    return formatSpan(room.togetherLive());
  });

  const tipOpen = ref(false);
  let tipTimer: number | undefined;
  let tipHideTimer: number | undefined;
  let tipAutoTimer: number | undefined;

  /**
   * 有新的借用请求时自动把悬浮窗弹出来。
   *
   * 这类请求有时限（对方在等），挂在悬浮窗里但用户不去悬停就等于没通知。
   * 只在**新增**时弹：把已有的请求集合记下来比对，避免每拍房间快照都重弹一次
   * 把用户手动关掉的窗口又顶开。
   *
   * 用 `platform` 做键：同一平台重复请求算同一个，不重弹。
   */
  let knownRequests = new Set<string>();
  let requestsPrimed = false;

  watch(
    shareRequests,
    (list) => {
      const next = new Set(list.map((item) => item.platform));
      /*
       * 首轮只记录不弹：进房间时可能已经有挂着的历史请求，
       * 一进来就把悬浮窗顶开会打断正在做的事。
       */
      if (!requestsPrimed) {
        requestsPrimed = true;
        knownRequests = next;
        return;
      }
      const fresh = [...next].some((platform) => !knownRequests.has(platform));
      knownRequests = next;
      /*
       * 已经开着就不用再管；只在它自己还没弹出来时补一下。
       *
       * `autoSuppressed` 用来压掉「被盖住的那个」：主窗口顶栏和全屏播放页
       * 各挂了一个 OutputHub，两边都会收到同一条请求，不压就会同时弹两个框。
       */
      if (fresh && !tipOpen.value && !autoSuppressed?.value) autoShowTip();
    },
    { immediate: true },
  );

  function showTip(): void {
    if (tipHideTimer !== undefined) {
      window.clearTimeout(tipHideTimer);
      tipHideTimer = undefined;
    }
    // 鼠标真的在上面，就别再自动收。
    if (tipAutoTimer !== undefined) {
      window.clearTimeout(tipAutoTimer);
      tipAutoTimer = undefined;
    }
    tipOpen.value = true;
    if (tipTimer !== undefined) return;
    // 时长是按秒走的，悬停期间自己跟一下，别等下一次房间快照。
    tipTimer = window.setInterval(() => {
      roomTick.value += 1;
    }, 1000);
  }

  /**
   * 收到借用请求时把悬浮窗顶出来。
   *
   * 和 `showTip` 的区别是它要自己收回去：鼠标根本不在徽标上，
   * `mouseleave` 不会触发，不收的话这块浮层会一直挂在那里挡着。
   * 给足 12 秒——够看清是谁要什么，也不至于赖着不走。
   */
  function autoShowTip(): void {
    showTip();
    if (tipAutoTimer !== undefined) window.clearTimeout(tipAutoTimer);
    tipAutoTimer = window.setTimeout(() => {
      tipAutoTimer = undefined;
      hideTip();
    }, 12000);
  }

  function hideTip(): void {
    if (tipAutoTimer !== undefined) {
      window.clearTimeout(tipAutoTimer);
      tipAutoTimer = undefined;
    }
    if (tipHideTimer !== undefined) window.clearTimeout(tipHideTimer);
    /*
     * 延后一点再收。
     *
     * 鼠标从徽标往下走的那一刻就算「离开」了，没有这段宽限，
     * 浮层根本来不及被看到（也接不住从徽标移进浮层的那一下）。
     */
    tipHideTimer = window.setTimeout(() => {
      tipOpen.value = false;
      tipHideTimer = undefined;
      if (tipTimer !== undefined) {
        window.clearInterval(tipTimer);
        tipTimer = undefined;
      }
    }, 120);
  }

  /**
   * 点徽标去一起听页面。
   *
   * 弹出式播放窗口里自己做不了主：只把路由交给主窗口，自己保持开着
   * （播放页全局只有一份，别点一下徽标就把窗口关掉）。
   */
  function openTogether(): void {
    if (new URLSearchParams(window.location.search).get('window') === 'nowplaying') {
      window.sakura.nowPlaying.sendCommand({ type: 'navigate', path: '/together' });
      return;
    }
    void router.push('/together');
  }

  /* ---------------- 汇总 ---------------- */

  /**
   * 投送那一段的文案。
   *
   * 要区分两种语义，否则「3 台设备投送中」看不出其中两台只是各放各的
   * 一首歌（单次）、另一台才是跟着本机在放：
   *
   * - 只有跟随 → `投送到 客厅电视` / `2 台设备投送中`（老文案，别改）
   * - 只有单次 → `单次投放到 客厅电视` / `2 台设备单次投送`
   * - 两种都有 → `投送中 · 单次 1 · 跟随 2`
   */
  const castSummary = computed(() => {
    const follow = followTargets.value;
    const single = singleTargets.value;

    if (follow.length === 0) {
      if (single.length === 0) return '';
      return single.length === 1
        ? `单次投放到 ${single[0].label}`
        : `${single.length} 台设备单次投送`;
    }
    if (single.length === 0) {
      return follow.length === 1 ? `投送到 ${follow[0].label}` : `${follow.length} 台设备投送中`;
    }
    return `投送中 · 单次 ${single.length} · 跟随 ${follow.length}`;
  });

  /**
   * 胶囊上的一句话：数量多于一个时只说「几台」。
   *
   * 投送、跟随本机、我跟随别人三件事可能同时成立，用 ` · ` 连起来。
   */
  const summary = computed(() => {
    const parts: string[] = [];
    if (castSummary.value) parts.push(castSummary.value);
    if (followers.value.length === 1) parts.push(`${followers.value[0].label} 跟随中`);
    else if (followers.value.length > 1) parts.push(`${followers.value.length} 台设备跟随中`);
    if (followingDevice.value) parts.push(`正在跟随 ${followingDevice.value.label}`);
    return parts.join(' · ');
  });

  /**
   * 下拉里的条目总数：投送、跟随本机、自己跟随。
   *
   * **不算一起听**：它在下拉里没有行（单独一个徽标，悬浮窗也是自己的），
   * 算进来会让「只有一起听 + 一台投送」时莫名其妙地展开下拉。
   *
   * **也不算会员请求**：它挂在一起听徽标的悬浮窗里，不在这颗胶囊的下拉里。
   */
  const totalCount = computed(
    () => castTargets.value.length + followers.value.length + (followingDevice.value ? 1 : 0),
  );

  /** 胶囊本体有没有内容：只有一起听时它不出现（那件事由徽标表达）。 */
  const showChip = computed(() => totalCount.value > 0);

  /**
   * 只有一个设备时不展开下拉。
   *
   * 只有一条时下拉里就一行，和胶囊上写的是同一句话，展开纯属多余；
   * 而且那一行唯一的操作（断开）点胶囊本身也能做。两个以上才需要「看是哪几台」。
   */
  const expandable = computed(() => totalCount.value > 1);

  /** 有没有东西要显示：一起听也算（它是独立徽标，但挂同一个容器）。 */
  const visible = computed(
    () => totalCount.value > 0 || inRoom.value,
  );

  /* ---------------- 断开 ---------------- */

  /**
   * 弹窗里把断开意图发回主窗口。
   *
   * 只有 `mirror` 存在时才会调用——那说明自己是弹出窗口，真实输出在
   * 另一个进程里，本地既没有 `player.remote` 也没有 `devices` store。
   */
  function sendCommand(command: NowPlayingCommand): void {
    window.sakura.nowPlaying.sendCommand(command);
  }

  /**
   * 点胶囊：全部断开。
   *
   * 三类状态各自有断开方式，都算「全部」：
   * - 投送 → 跟随的那几台 `detachRemote`（本机接着放），单次的那几台停掉设备
   * - 跟随本机 → 逐台发 `unfollow`
   * - 本机跟随别人 → 自己停止跟随
   *
   * 一起听不在内：那是房间，断它等于退房，语义完全不同。
   */
  function detachAll(): void {
    if (isMirror) {
      // 弹窗：真实输出在主窗口，发一条命令让它全断。
      sendCommand({ type: 'detachOutput' });
      return;
    }
    if (castTargets.value.length > 0) void cast.releaseAll();
    for (const follower of followers.value) {
      const device = devices.others.find((item) => item.deviceId === follower.id);
      if (device) void devices.cancelFollow(device);
    }
    if (followingDevice.value) devices.stopFollowing();
  }

  /**
   * 断开单台投送设备：还有别的设备时只停这一台。
   *
   * 不区分跟随 / 单次——`cast.release` 按「这台现在在哪个 store 里」路由，
   * 跟随走 `removeRemoteTarget`（声音退回本机），单次走协议自己的 `release`
   * （设备停下，本机本来就没事）。
   */
  function detachCast(id: string): void {
    if (isMirror) {
      sendCommand({ type: 'detachOutput', target: { kind: 'cast', id } });
      return;
    }
    void cast.release(id);
  }

  /**
   * 请某台设备停止跟随本机。
   *
   * 按 id 找 store 里的设备对象——镜像里只有 id 和名字，不能直接拿去发指令。
   */
  function stopFollower(id: string): void {
    if (isMirror) {
      sendCommand({ type: 'detachOutput', target: { kind: 'follower', id } });
      return;
    }
    const device = devices.others.find((item) => item.deviceId === id);
    if (device) void devices.cancelFollow(device);
  }

  /** 本机停止跟随别人。 */
  function stopFollowing(): void {
    if (isMirror) {
      sendCommand({ type: 'detachOutput', target: { kind: 'following', id: '' } });
      return;
    }
    devices.stopFollowing();
  }

  /* ---------------- 下拉的悬停 ---------------- */

  const open = ref(false);

  /*
   * 悬停展开的宽限期。
   *
   * 鼠标从胶囊移向下拉时中间会经过几像素的间隙，直接收起会让下拉「够不着」。
   * 留一小段延迟，指针进到下拉里就取消收起。
   */
  let closeTimer: number | undefined;

  function show(): void {
    if (closeTimer !== undefined) {
      window.clearTimeout(closeTimer);
      closeTimer = undefined;
    }
    // 只有一台时不展开：胶囊本身已经说清楚了。
    if (!expandable.value) return;
    open.value = true;
  }

  function hide(): void {
    if (closeTimer !== undefined) window.clearTimeout(closeTimer);
    closeTimer = window.setTimeout(() => {
      open.value = false;
      closeTimer = undefined;
    }, 140);
  }

  /*
   * 设备从多台减到一台（断掉其中一台）时，下拉已经没内容可列了。
   * 直接收起，别留一个空壳浮在那里。
   */
  watch(expandable, (can) => {
    if (!can) open.value = false;
  });

  onBeforeUnmount(() => {
    if (closeTimer !== undefined) window.clearTimeout(closeTimer);
    if (tipTimer !== undefined) window.clearInterval(tipTimer);
    if (tipHideTimer !== undefined) window.clearTimeout(tipHideTimer);
    if (tipAutoTimer !== undefined) window.clearTimeout(tipAutoTimer);
  });

  return {
    room,
    castTargets,
    followTargets,
    singleTargets,
    followingDevice,
    followers,
    inRoom,
    partnerOnline,
    shareRequests,
    PLATFORM_LABEL,
    acceptShare,
    askShare,
    confirmShare,
    cancelShare,
    shareConfirm,
    rejectShare,
    initial,
    tipSession,
    tipTotal,
    tipOpen,
    showTip,
    hideTip,
    openTogether,
    summary,
    totalCount,
    showChip,
    expandable,
    visible,
    detachAll,
    detachCast,
    stopFollower,
    stopFollowing,
    open,
    show,
    hide,
  };
}
