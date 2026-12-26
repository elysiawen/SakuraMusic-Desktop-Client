import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';
import type { DesktopConfig } from '@shared/ipc';
import { ApiError } from '@/api/client';
import {
  connectApi,
  localDeviceKind,
  type CommandAction,
  type RemoteDevice,
  type RemotePlayMode,
  type RemoteTrack,
} from '@/api/connect';
import type { Platform, UnifiedTrack } from '@/api/types';
import { useToast } from '@/composables/useToast';
import { useAuthStore } from './auth';
import { usePlayerStore } from './player';

/**
 * 多设备在线与遥控。
 *
 * 「在线」= 一条活着的 SSE 长连接（由主进程透传网关），与状态上报频率无关。
 * 上报是稀疏的：只在播放/暂停、换歌、队列、模式、音量、跟随关系变化时发，
 * 以及播放进度偏离推算值太多时补一次；网关把整份设备列表广播给同账号设备。
 *
 * 播放进度由控制端按 `positionAt` + 服务端时间偏移推算，所以不需要周期对表；
 * 这也避免了监听 `currentTime`（每 250ms 变一次）造成的持续小流量。
 */

/** 上报失败后的重试间隔：只对网络抖动与 5xx 生效，业务错误重试也没用。 */
const RETRY_DELAYS_MS = [800, 2_400];
/** 偏差检测的采样间隔：纯本地数值比较，不产生任何请求。 */
const DRIFT_CHECK_MS = 1_000;
/** 实际进度与「上次上报位置 + 本地已流逝时间」相差多少秒才算出了事。 */
const DRIFT_THRESHOLD_S = 1.5;
/** 两次「因偏差补报」之间的最小间隔，免得卡顿时补得比周期上报还勤。 */
const DRIFT_COOLDOWN_MS = 5_000;
/** 音量/静音上报的防抖间隔：拖动一次不变成几十个请求。 */
const VOLUME_REPORT_DEBOUNCE_MS = 300;

const PLAY_MODES: RemotePlayMode[] = ['order', 'all', 'one', 'shuffle'];

/** 设备名的长度上限，与网关的清洗规则保持一致。 */
const NAME_MAX = 40;

/** 下发指令后等目标设备补报状态的时长，超了就提示「可能已离线」。 */
const COMMAND_ACK_MS = 4_000;
/** 等对方补报时的查询间隔，纯本地数值比较。 */
const COMMAND_ACK_POLL_MS = 80;

/** 等「接管」的回程（对方把队列 `transfer` 回来）最长多久。 */
const TAKE_OVER_MS = 5_000;

/** 向对方要播放列表的最短间隔：面板反复开合不该变成请求洪流。 */
const QUEUE_ASK_GAP_MS = 1_500;
/** 遥控改了对方队列之后，等它落地再要最新那份（太快会拿到改之前的）。 */
const QUEUE_REFRESH_DELAY_MS = 400;
/**
 * 对方队列在控制端最多缓存多少首。
 *
 * 队列要经网关转发一次，而指令 payload 的上限是 512KB；每首都带取流坐标，
 * 截到 200 首与「一起听」的房间队列是同一量级，够显示也够操作。
 */
const REMOTE_QUEUE_MAX = 200;

/** 本地节拍间隔：广播是稀疏的，两次广播之间目标仍在走。 */
const FOLLOW_TICK_MS = 250;
/** 死区：偏差小于它视为已对齐。独立缓冲/解码的稳态误差常在 ±100~300ms，太窄会来回微调。 */
const FOLLOW_DEADBAND_MS = 120;
/** 偏差超过它才 seek（再小一律交给速率微调）。 */
const FOLLOW_SEEK_MS = 800;
/** 比例系数：偏差（秒）× 0.5 得到速率修正量，再截到 ±5%。 */
const FOLLOW_TRIM_GAIN = 0.5;
const FOLLOW_TRIM_MAX = 0.05;
/** seek 之后的冷却：跳转命令与 currentTime 更新都有延迟。 */
const FOLLOW_SEEK_COOLDOWN_MS = 1_800;
/**
 * 换曲 / 刚开始跟随后的「起播稳定窗口」。
 *
 * 起播要解析地址、等缓冲，目标在这段时间里已经往前走了几百毫秒；残差常常落在
 * 120ms~800ms 之间，按正常规则只会用 5% 速率慢慢追，要十几秒才对齐。窗口内改用
 * 更小的 seek 阈值、更短的冷却，按实测偏差补 seek；必须等本地真正出声后再动。
 */
const FOLLOW_SETTLE_MS = 3_000;
const FOLLOW_SETTLE_SEEK_MS = 200;
const FOLLOW_SETTLE_COOLDOWN_MS = 500;
/** 窗口内最多补几次 seek，防止缓冲迟迟不完成时反复 seek。 */
const FOLLOW_SETTLE_SEEK_LIMIT = 5;
/** 对时采样次数与刷新间隔（见 docs/connect-protocol.md 6.4）。 */
const CLOCK_SAMPLES = 5;
const CLOCK_REFRESH_MS = 60_000;
/**
 * 目标设备在广播里缺席多久，才认定它真的下线。
 *
 * 设备重连时，旧连接被摘除与新连接入册之间会短暂不在列表里。一帧看不见就停止跟随，
 * 一次毫秒级的中断会让同步播放永久停摆 —— following 已经清掉，对方回来了也不会自动恢复。
 */
const LEADER_GRACE_MS = 15_000;

/**
 * SSE 永久关闭后的重建间隔。
 *
 * 浏览器只在网络层断开时自动重连；重连请求一旦拿到非 200（BFF 502、网关 504、
 * 401 等），EventSource 会直接进入 CLOSED 并且再也不试。故障恢复后必须自己重建。
 */
const SSE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];

/** 一次远程指令的最终结果：`ok` 表示对方确实执行了（补报了新状态）。 */
export type ControlResult = 'ok' | 'noResponse' | 'offline' | 'failed';

/** 控制端缓存的一份对方队列快照（`queue` 请求的应答）。 */
export interface RemoteQueue {
  queue: RemoteTrack[];
  /** 应答那一刻对方正在播的下标。 */
  index: number;
  /** 收到时刻（本地时钟）。 */
  at: number;
}

/**
 * 一起听（房间）事件的订阅口。
 *
 * 房间事件与设备事件复用**同一条** SSE（见网关 `services/rooms.ts` 的推送），但两者的
 * store 是分开的。让 `devices` 反过来导入 `room` 会形成循环依赖（room 需要 selfId 与
 * 时间偏移），所以这里只留一个模块级的转发口，由 room store 自己订阅。
 */
type RoomEventHandler = (event: string, payload: unknown) => void;

const roomHandlers = new Set<RoomEventHandler>();

/** 订阅房间事件（`room` / `room-playback` / `room-entitlement`，以及重连后的 `hello`）。 */
export function onRoomEvent(handler: RoomEventHandler): () => void {
  roomHandlers.add(handler);
  return () => {
    roomHandlers.delete(handler);
  };
}

function emitRoomEvent(event: string, payload: unknown): void {
  for (const handler of roomHandlers) {
    try {
      handler(event, payload);
    } catch {
      // 一个订阅者出错不该影响其它订阅者，更不该把 SSE 回调打崩。
    }
  }
}

/**
 * 「把一起听席位接到本机」的转发口。
 *
 * 设备 store 不能直接导入房间 store（房间反过来要用 selfId、serverOffset 与 send，
 * 直接互相 import 会成环），所以和房间事件一样留一个模块级注册点，由 room store 自己填。
 */
let takeSeatHandler: (() => void) | null = null;

/** 注册「接走一起听席位」的处理函数（传 `null` 注销）。 */
export function setTakeSeatHandler(handler: (() => void) | null): void {
  takeSeatHandler = handler;
}

/** 房间事件名，与网关推送的事件名一致。 */
const ROOM_EVENTS = ['room', 'room-playback', 'room-entitlement'] as const;

function isPlayMode(value: unknown): value is RemotePlayMode {
  return typeof value === 'string' && PLAY_MODES.includes(value as RemotePlayMode);
}

/** 把本地曲目裁成「对方看列表需要的那几个字段」。 */
function toRemoteTrack(track: UnifiedTrack): RemoteTrack {
  return {
    key: track.key,
    title: track.title,
    artists: track.artists.map((item) => item.name).join(' / '),
    album: track.album.name,
    cover: track.album.cover ?? null,
    durationMs: track.durationMs,
    sources: track.sources.map((source) => ({
      platform: source.platform,
      id: source.id,
      mid: source.mid,
      numericId: source.numericId,
    })),
    // 角标与借用策略都要靠它：跟随端不会再去补一次单曲详情。
    vip: track.vip,
  };
}

export const useDevicesStore = defineStore('devices', () => {
  const player = usePlayerStore();
  const auth = useAuthStore();
  const toast = useToast();

  const selfId = ref('');
  const deviceName = ref('');
  const devices = ref<RemoteDevice[]>([]);
  const connected = ref(false);
  const error = ref('');
  /** 服务端时间 - 本机时间（毫秒）。推算对方进度时用。 */
  const serverOffset = ref(0);

  /** 正在跟随的设备 id（null = 没在跟随）。 */
  const following = ref<string | null>(null);

  /** 按 deviceId 缓存的对方播放列表（`queue` 请求的应答）。 */
  const remoteQueues = ref<Record<string, RemoteQueue>>({});

  let source: EventSource | null = null;
  /** SSE 彻底关闭后的重建定时器与退避次数。 */
  let sseRetryTimer: number | undefined;
  let sseRetryAttempt = 0;
  let stopStateWatch: (() => void) | null = null;
  let stopSeekWatch: (() => void) | null = null;
  let stopVolumeWatch: (() => void) | null = null;
  let volumeReportTimer: number | undefined;
  let driftTimer: number | undefined;
  /** 上次上报的进度基准：位置 + 本地单调时刻（系统校时不会让挂钟跳变）。 */
  let baseline: { position: number; at: number } | null = null;
  let lastDriftReportAt = -Infinity;
  /** 每台设备上一次「要队列」的时刻，用来给反复开合的面板去重。 */
  const queueAskedAt = new Map<string, number>();
  /** 已收到过几次对端的 `transfer`（回程），「接管」等的是它。 */
  const transferSeq = ref(0);
  /** 跟随目标开始缺席的时刻；null 表示它就在列表里。 */
  let leaderMissingSince: number | null = null;
  let followTimer: number | undefined;
  let followTickTimer: number | undefined;
  let clockRefreshTimer: number | undefined;
  /** 换歌过程中别再被下一轮广播打断（切换曲目本身又会触发一轮广播）。 */
  let syncing = false;

  const selfDevice = computed(
    () => devices.value.find((item) => item.deviceId === selfId.value) ?? null,
  );
  const others = computed(() => devices.value.filter((item) => item.deviceId !== selfId.value));
  const onlineOthers = computed(() => others.value.filter((item) => item.online));
  /** 别处有歌在放：用于在入口上提示「另一台设备正在播放」。 */
  const othersPlaying = computed(() => others.value.some((item) => item.state?.playing === true));

  function snapshot(): Record<string, unknown> {
    const track = player.current;

    return {
      track: track
        ? {
            key: track.key,
            title: track.title,
            artists: track.artists.map((artist) => artist.name).join(' / '),
            album: track.album.name,
            cover: track.album.cover ?? null,
            durationMs: track.durationMs,
            sources: track.sources.map((source) => ({
              platform: source.platform,
              id: source.id,
              mid: source.mid,
              numericId: source.numericId,
            })),
            // 与 Web / 安卓端一致：会员标记必须跟着广播走。
            vip: track.vip,
          }
        : null,
      playing: player.playing,
      // 直接读元素时钟：currentTime 依赖 timeupdate（约 4Hz），上报时最多差 250ms。
      position: player.preciseTime(),
      // 音频元数据没加载出来时用曲目自带时长兜底，免得远端显示 0:00。
      duration: player.duration > 0 ? player.duration : track ? track.durationMs / 1000 : 0,
      volume: player.muted ? 0 : player.volume,
      quality: player.actualQuality ?? player.quality,
      queueLength: player.queue.length,
      playMode: player.mode,
      // 让别的设备看得到「本机在跟着谁」，被跟随的一方才能确认对方跟上了。
      following: following.value ?? undefined,
    };
  }

  /**
   * 把本机播放状态报给网关，由它广播给同账号的其它设备。
   *
   * 这是唯一的上行通道、没有周期对表兜底，所以失败必须重试：
   * 丢一次会一直错到用户再操作一次。4xx 是请求本身的问题，重试没用。
   */
  async function report(attempt = 0): Promise<void> {
    if (!connected.value || !selfId.value) return;
    try {
      await connectApi.reportState(selfId.value, snapshot());
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) return;
      if (attempt >= RETRY_DELAYS_MS.length) return;
      await new Promise<void>((done) =>
        window.setTimeout(done, RETRY_DELAYS_MS[attempt] ?? 2_400),
      );
      return report(attempt + 1);
    }
    // 上报成功即刷新基准：控制端看到的正是「这个位置 + 服务端盖的这个时刻」。
    baseline = { position: player.preciseTime(), at: performance.now() };
  }

  /**
   * 偏差检测：把「实际进度」与「上次上报位置 + 本地已流逝时间」比一比。
   * 兜的是主 watch 看不见的两类情况：播放中拖进度条、音频缓冲卡顿。
   * 全是本地计算，正常情况下一个字节都不发。
   */
  function checkDrift(): void {
    if (!baseline || !player.playing) return;
    const now = performance.now();
    const expected = baseline.position + (now - baseline.at) / 1000;
    if (Math.abs(player.preciseTime() - expected) < DRIFT_THRESHOLD_S) return;
    // 卡顿时偏差会一直存在，冷却期内不重复补报。
    if (now - lastDriftReportAt < DRIFT_COOLDOWN_MS) return;
    lastDriftReportAt = now;
    void report();
  }

  function startReporting(): void {
    if (stopStateWatch) return;

    // 主路径：播放/暂停、换歌、队列长度、模式、跟随关系一变就立刻上报。
    // 刻意不监听 currentTime——它每 250ms 变一次，会让上报变成持续的小流量。
    stopStateWatch = watch(
      () =>
        [
          player.playing,
          player.current?.key ?? '',
          player.index,
          player.queue.length,
          player.mode,
          following.value ?? '',
        ].join('|'),
      () => void report(),
    );

    // 暂停状态下拖进度条：主 watch 看不见 currentTime，偏差检测又只在播放中跑。
    stopSeekWatch = watch(
      () => player.currentTime,
      () => {
        if (!player.playing) void report();
      },
    );

    // 音量/静音拖动很频繁，单独防抖，别混进「立刻上报」的那一路。
    stopVolumeWatch = watch(
      () => [player.volume, player.muted].join('|'),
      () => {
        if (volumeReportTimer !== undefined) window.clearTimeout(volumeReportTimer);
        volumeReportTimer = window.setTimeout(() => {
          volumeReportTimer = undefined;
          void report();
        }, VOLUME_REPORT_DEBOUNCE_MS);
      },
    );

    if (driftTimer === undefined) driftTimer = window.setInterval(checkDrift, DRIFT_CHECK_MS);
  }

  /*
   * 跟随推算用的服务端时间锚点（单调时钟）。
   *
   * `serverNowMs() = performance.now() + clockOffsetMono`。不用挂钟：系统校时、
   * 睡眠唤醒会让 Date.now() 跳变，那次跳变会被误当成「目标瞬间走快/走慢」。
   * 房间展示仍用 `serverOffset`（挂钟口径），两套互不影响。
   */
  let clockOffsetMono = Date.now() - performance.now();
  let clockCalibrated = false;

  function serverNowMs(): number {
    return performance.now() + clockOffsetMono;
  }

  /** 广播里的 serverNow 是单程估算：只在还没做往返校准时兜底。 */
  function applyServerNowFallback(serverNow: number): void {
    if (clockCalibrated) return;
    clockOffsetMono = serverNow - performance.now();
  }

  /**
   * 往返对时：连采几次，取 RTT 最小的一条（误差约为 RTT/2）。
   *
   * 单靠 `devices` 里的 serverNow 会把单程投递延迟整体算进偏移，而跟随同步
   * 恰恰卡在这个量级上。
   */
  async function calibrateClock(): Promise<void> {
    let bestRtt = Infinity;
    let bestOffset = clockOffsetMono;
    for (let i = 0; i < CLOCK_SAMPLES; i += 1) {
      const sentAt = performance.now();
      try {
        const { serverNow } = await connectApi.time();
        const receivedAt = performance.now();
        const rtt = receivedAt - sentAt;
        if (rtt < bestRtt) {
          bestRtt = rtt;
          bestOffset = serverNow - (sentAt + receivedAt) / 2;
        }
      } catch {
        // 网络抖动：连续几次都失败多半是断了，别把 5 个超时串起来等。
        break;
      }
    }
    if (bestRtt === Infinity) return;
    clockOffsetMono = bestOffset;
    clockCalibrated = true;
  }

  /** 把某台设备上报的进度推算到「现在」，已校正时钟差。 */
  function positionOf(device: RemoteDevice): number {
    const state = device.state;
    if (!state) return 0;
    if (!state.playing) return state.position;

    const elapsed = (serverNowMs() - state.positionAt) / 1000;
    const next = state.position + Math.max(0, elapsed);
    return state.duration > 0 ? Math.min(state.duration, next) : next;
  }

  /**
   * 发一条指令，只关心网关有没有接住（失败会抛）。
   *
   * 与 [control] 的区别：不弹错、不挂「对方到底响应了没有」的送达确认。
   */
  async function post(target: string, action: CommandAction, payload?: unknown): Promise<void> {
    if (!selfId.value) throw new Error('还没有连上设备服务');
    await connectApi.sendCommand({ deviceId: selfId.value, target, action, payload });
  }

  /** 只发指令、不等回执：用于不改变播放状态的一类动作（如一起听接席位）。 */
  async function send(target: string, action: CommandAction, payload?: unknown): Promise<boolean> {
    if (!target) return false;
    try {
      await post(target, action, payload);
      return true;
    } catch {
      return false;
    }
  }

  function applyDevices(payload: { devices?: RemoteDevice[]; serverNow?: number }): void {
    devices.value = payload.devices ?? [];
    if (typeof payload.serverNow === 'number') {
      serverOffset.value = payload.serverNow - Date.now();
      applyServerNowFallback(payload.serverNow);
    }
    // 设备下线后它那份播放列表缓存就没用了：留着的话，它重新上线时会先闪一屏旧队列。
    pruneRemoteQueues();
    // 每次广播都把跟随锚点刷新到最新位置；没有广播的间隙由本地节拍推进。
    refreshFollowAnchor();
  }

  function handleHello(data: { deviceId?: string; devices?: RemoteDevice[]; serverNow?: number }): void {
    selfId.value = String(data.deviceId ?? '');
    applyDevices(data);
    connected.value = true;
    error.value = '';
    void report();
    // 房间 store 靠这一帧知道「连接回来了」，好重新对账自己还在不在房间里。
    emitRoomEvent('hello', data);
    void syncToLeader();
  }

  // ---- 远程队列 ----

  function pruneRemoteQueues(): void {
    const alive = new Set(devices.value.map((item) => item.deviceId));
    const next: Record<string, RemoteQueue> = {};
    let dropped = false;
    for (const [id, entry] of Object.entries(remoteQueues.value)) {
      if (alive.has(id)) next[id] = entry;
      else dropped = true;
    }
    if (dropped) remoteQueues.value = next;
  }

  /** 向某台设备要一份播放列表快照。 */
  async function requestQueue(target: string, force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - (queueAskedAt.get(target) ?? 0) < QUEUE_ASK_GAP_MS) return;
    queueAskedAt.set(target, now);
    await send(target, 'queue');
  }

  /** `queue` 请求的应答：把本机队列回传给请求方。 */
  async function replyQueue(target: string): Promise<void> {
    await send(target, 'queueState', {
      queue: player.queue.slice(0, REMOTE_QUEUE_MAX).map(toRemoteTrack),
      index: player.index,
    });
  }

  /** 记下收到的队列快照。 */
  function rememberQueue(from: string, data: Record<string, unknown>): void {
    if (!from) return;
    const queue = Array.isArray(data.queue) ? (data.queue as RemoteTrack[]) : [];
    const index = Number(data.index);
    remoteQueues.value = {
      ...remoteQueues.value,
      [from]: {
        queue: queue.slice(0, REMOTE_QUEUE_MAX),
        index: Number.isInteger(index) ? index : 0,
        at: Date.now(),
      },
    };
  }

  /**
   * 遥控对方的播放列表：跳播 / 移除 / 追加。
   *
   * 本地缓存先按意图就地改掉（点下去马上有反馈），随后再向对方要一份最新的对齐 ——
   * 乐观更新只是为了不让人干等一个往返，最终仍以对方回传的那份为准。
   */
  async function controlQueue(
    target: string,
    action: 'playAt' | 'remove' | 'add',
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    const ok = await send(target, action, payload);
    if (!ok) {
      toast.info('对方没有响应，可能已离线');
      return false;
    }

    const cached = remoteQueues.value[target];
    if (cached) {
      const queue = [...cached.queue];
      let index = cached.index;
      if (action === 'playAt') {
        const at = Number(payload.index);
        if (Number.isInteger(at) && at >= 0 && at < queue.length) index = at;
      } else if (action === 'remove') {
        const at = Number(payload.index);
        if (Number.isInteger(at) && at >= 0 && at < queue.length) {
          queue.splice(at, 1);
          if (at < index) index -= 1;
          else if (at === index) index = Math.min(index, queue.length - 1);
        }
      } else if (action === 'add' && payload.track) {
        // 同一首已经在对方队列里时对方会拒绝，这里不猜它的结果：等 400ms 后的刷新对齐。
        queue.push(toRemoteTrack(payload.track as UnifiedTrack));
      }
      remoteQueues.value = { ...remoteQueues.value, [target]: { queue, index, at: Date.now() } };
    }

    window.setTimeout(() => void requestQueue(target, true), QUEUE_REFRESH_DELAY_MS);
    return true;
  }

  // ---- 本机执行远程指令 ----

  /** 对方要接管：把队列交出去，然后停下自己。 */
  async function handover(target: string): Promise<void> {
    if (!target) return;
    await post(target, 'transfer', {
      queue: player.queue,
      index: player.index,
      position: player.currentTime,
      playing: player.playing,
    });
    player.pause();
    toast.info('播放已移交到另一台设备');
  }

  /** 接管对方的队列：铺到播放器上并从对方的位置接着放。 */
  async function adopt(payload: Record<string, unknown>): Promise<void> {
    const incoming = Array.isArray(payload.queue) ? (payload.queue as UnifiedTrack[]) : [];
    if (incoming.length === 0) return;

    const index = Number(payload.index ?? 0);
    const position = Number(payload.position ?? 0);

    await player.playQueue(incoming, Number.isFinite(index) ? index : 0);
    if (position > 0.5) player.seek(position);
    /*
     * 只交一首过来的，是「投送到设备」（曲目右键那条路），不是「转移播放」。
     *
     * 两者走的是同一条 `transfer`，区别只在 `queue` 的长度。都提示「已接管对方的
     * 播放队列」的话，用户看到自己桌面上只有一首歌、队列却号称被接管了，
     * 只会以为哪里出了问题。
     */
    toast.info(incoming.length === 1 ? '对方把这一首投过来了' : '已接管对方的播放队列');
  }

  async function applyCommand(command: {
    from: string;
    action: string;
    payload: unknown;
  }): Promise<void> {
    const payload = (command.payload ?? {}) as Record<string, unknown>;

    /*
     * 队列快照的往返既不碰播放器、也不改变任何状态，所以不进下面那段「执行 → 补报」：
     * 一次列表请求不该再触发一轮 devices 全量广播。
     */
    if (command.action === 'queueState') {
      rememberQueue(command.from, payload);
      return;
    }
    if (command.action === 'queue') {
      await replyQueue(command.from);
      return;
    }

    switch (command.action) {
      case 'play':
      case 'transfer': {
        const queue = Array.isArray(payload.queue) ? (payload.queue as UnifiedTrack[]) : [];
        if (queue.length > 0) await adopt(payload);
        else player.play();
        // 回程到了：正等着的 takeOver 靠它判成功（`play` 不算，那只是让我们开始播）。
        if (command.action === 'transfer') transferSeq.value += 1;
        break;
      }
      case 'pause':
        player.pause();
        break;
      case 'toggle':
        player.toggle();
        break;
      case 'next':
        await player.next();
        break;
      case 'prev':
        await player.prev();
        break;
      case 'seek':
        player.seek(Number(payload.position ?? 0));
        break;
      case 'volume':
        /*
         * 只改本机音量，别下发。
         *
         * 这条命令说的是「把**这一台**的音量设成 X」（用户在设备卡片上拖的
         * 那一张）。用 `player.setVolume` 会走投送分支，本机若正在投送到
         * 别的设备，那些设备的声音也会跟着变——用户只动了一张卡片。
         *
         * 播放条上的音量是另一回事，那个确实要统一调整所有投送设备，
         * 走的是 `player.setVolume`，和这里不冲突。
         */
        player.setLocalVolumeOnly(Number(payload.volume ?? 1));
        break;
      case 'mode':
        if (isPlayMode(payload.mode)) player.setMode(payload.mode);
        break;
      case 'playAt':
        if (typeof payload.index === 'number') void player.playAt(payload.index);
        break;
      case 'remove':
        player.removeFromQueueAt(Number(payload.index ?? -1));
        break;
      case 'add':
        if (payload.track) player.enqueue(payload.track as UnifiedTrack);
        break;
      case 'release':
        // 别的设备要接管：停下自己，把队列与进度交回去（收件人是发起方）。
        await handover(command.from);
        break;
      case 'takeSeat':
        /*
         * 一起听：另一台设备请本机把房间的席位接过去。
         * 走的是和「转移到本机」完全同一条路（`join` 接席位），不另起一套实现。
         */
        takeSeatHandler?.();
        break;
      case 'follow': {
        // 对端请本机跟随它：收件人就是发起方。
        if (!command.from) break;
        beginFollowing(command.from);
        const name = devices.value.find((item) => item.deviceId === command.from)?.name ?? '对方';
        toast.info(`已跟随「${name}」播放`);
        break;
      }
      case 'unfollow':
        // 对方撤回了请求。只清「跟着它」这一种，避免误伤本机自己设的跟随对象。
        if (command.from && following.value !== command.from) break;
        stopFollowing(true);
        break;
      default:
        break;
    }

    // 立刻补报：控制端靠「这台设备的 positionAt 变了」确认指令真的被执行了，
    // 不能等下一次状态变化才广播。
    void report();
  }

  // ---- 跟随播放 ----

  /**
   * 沿跟随链走到源头：目标自己也在跟别人时，本机该对的是链尾那台。
   *
   * 中间每一台都只是镜像，跟着它等于把它的残差再叠一层，源头换歌时还要多等一次转发。
   * 成环时停在**最初请求的那台**：停在"环上的前一台"的话，下一个节拍会算出另一个答案，
   * 目标会在环上来回跳，并持续触发上报。
   */
  function resolveFollowSource(id: string): string {
    const seen = new Set<string>([selfId.value, id]);
    let current = id;

    for (;;) {
      const next = devices.value.find((item) => item.deviceId === current)?.state?.following;
      if (!next) return current;
      if (seen.has(next)) return id;
      if (!devices.value.some((item) => item.deviceId === next)) return current;
      seen.add(next);
      current = next;
    }
  }

  /**
   * 跟随目标的进度锚点。
   *
   * 收到广播时把「目标此刻的位置」钉下来，之后本地节拍用
   * `锚点位置 + 单调流逝时间` 推进，而不是每 250ms 用挂钟重算一遍 —— 后者会把
   * 本机时钟的抖动直接叠进目标进度里，正是来回摆动的来源之一。
   */
  interface FollowAnchor {
    deviceId: string;
    trackKey: string;
    position: number;
    at: number;
    playing: boolean;
    duration: number;
  }
  let followAnchor: FollowAnchor | null = null;
  /** 上一次因跟随而 seek 的时刻（performance.now()）。 */
  let lastFollowSeekAt = 0;
  /** 起播稳定窗口的截止时刻；窗口内用更小的 seek 阈值。 */
  let settleUntil = 0;
  /** 本次稳定窗口内已经补过几次 seek。 */
  let settleSeeks = 0;

  /** 收到广播时给跟随目标钉一个锚点。 */
  function refreshFollowAnchor(): void {
    if (!following.value) {
      followAnchor = null;
      return;
    }
    const target = resolveFollowSource(following.value);
    const state = devices.value.find((item) => item.deviceId === target)?.state;
    if (!state?.track) {
      followAnchor = null;
      return;
    }

    // 用**校正后的服务端时间**把目标位置推进到「现在」：不直接用广播里的
    // serverNow，是因为那还要再加一次单程投递延迟与抖动。
    const at = performance.now();
    let position = state.position;
    if (state.playing) {
      position += Math.max(0, (serverNowMs() - state.positionAt) / 1000);
    }
    if (state.duration > 0) position = Math.min(position, state.duration);

    followAnchor = {
      deviceId: target,
      trackKey: state.track.key,
      position: Math.max(0, position),
      at,
      playing: state.playing,
      duration: state.duration,
    };
  }

  /** 目标此刻的进度：从锚点按单调时钟推进（没有锚点时返回 null）。 */
  function followPositionNow(): number | null {
    const anchor = followAnchor;
    if (!anchor) return null;
    if (!anchor.playing) return anchor.position;
    const advanced = anchor.position + Math.max(0, (performance.now() - anchor.at) / 1000);
    return anchor.duration > 0 ? Math.min(advanced, anchor.duration) : advanced;
  }

  /** 目标设备缺席太久就真的收手（宽限期兜的是「瞬断重连」）。 */
  function expireLeaderIfGone(): void {
    if (!following.value || leaderMissingSince === null) return;
    if (performance.now() - leaderMissingSince < LEADER_GRACE_MS) return;

    leaderMissingSince = null;
    followAnchor = null;
    lastFollowSeekAt = 0;
    settleUntil = 0;
    settleSeeks = 0;
    following.value = null;
    stopFollowWatch();
    player.setPlaybackRate(1);
    toast.info('跟随的设备已离线，已停止同步');
  }

  function startFollowWatch(): void {
    if (followTimer === undefined) {
      followTimer = window.setInterval(expireLeaderIfGone, 1000);
    }
    if (followTickTimer === undefined) {
      followTickTimer = window.setInterval(() => void syncToLeader(), FOLLOW_TICK_MS);
    }
  }

  function stopFollowWatch(): void {
    if (followTimer !== undefined) {
      window.clearInterval(followTimer);
      followTimer = undefined;
    }
    if (followTickTimer !== undefined) {
      window.clearInterval(followTickTimer);
      followTickTimer = undefined;
    }
  }

  function startClockRefresh(): void {
    if (clockRefreshTimer !== undefined) return;
    clockRefreshTimer = window.setInterval(() => void calibrateClock(), CLOCK_REFRESH_MS);
  }

  function stopClockRefresh(): void {
    if (clockRefreshTimer === undefined) return;
    window.clearInterval(clockRefreshTimer);
    clockRefreshTimer = undefined;
  }

  /**
   * 建立跟随关系（本地点击与被遥控两条路径共用）。
   *
   * 先把时钟校准起来、再钉锚点：第一个节拍就可能用到目标进度，不能等下一次广播。
   */
  function beginFollowing(id: string): void {
    following.value = id;
    leaderMissingSince = null;
    followAnchor = null;
    lastFollowSeekAt = 0;
    // 刚开始跟随也是一次「起播」：本地可能还在半路，给一段更紧的对齐窗口。
    settleUntil = performance.now() + FOLLOW_SETTLE_MS;
    settleSeeks = 0;
    refreshFollowAnchor();
    void calibrateClock();
    startClockRefresh();
    startFollowWatch();
    void syncToLeader();
  }

  /**
   * 跟上目标设备的进度。
   *
   * 由两条路径驱动：`devices` 广播到达时立刻比对一次，以及跟随期间每 250ms 的
   * 本地节拍。后者是必需的 —— 广播是稀疏的，两次广播之间目标仍在走。
   *
   * 控制律分三段（阈值都按毫秒）：死区 → 比例速率微调 → seek。速率每个节拍重算，
   * 偏差一缩小修正量就跟着缩小，不会像固定 ±5% 那样追过头。
   */
  async function syncToLeader(): Promise<void> {
    if (!following.value || syncing) return;

    const target = resolveFollowSource(following.value);
    if (target !== following.value) following.value = target;

    const leader = devices.value.find((item) => item.deviceId === target);
    if (!leader) {
      if (leaderMissingSince === null) leaderMissingSince = performance.now();
      return;
    }
    leaderMissingSince = null;

    const state = leader.state;
    if (!state?.track) return;

    // 曲目不同：换歌。摘要里的歌手是拼好的字符串，还原成单条歌手即可（不影响播放）。
    if (state.track.key !== (player.current?.key ?? '')) {
      if (state.track.sources.length === 0) return;
      syncing = true;
      try {
        await player.playTrack({
          key: state.track.key,
          title: state.track.title,
          artists: [{ name: state.track.artists }],
          album: { name: state.track.album, cover: state.track.cover ?? undefined },
          durationMs: state.track.durationMs,
          sources: state.track.sources.map((item) => ({
            platform: item.platform as Platform,
            id: item.id,
            mid: item.mid,
            numericId: item.numericId,
          })),
          vip: state.track.vip,
        });
        // 取流是异步的，await 期间目标已经往前走了一段：目标位置必须在取流完成后再算。
        const at = followPositionNow() ?? positionOf(leader);
        // 起播残差常落在 120~800ms：窗口内改用 200ms 的 seek 阈值，按实测偏差补 seek。
        settleUntil = performance.now() + FOLLOW_SETTLE_MS;
        settleSeeks = 0;
        if (at > 0.5) {
          player.seek(at);
          lastFollowSeekAt = performance.now();
          settleSeeks = 1;
        }
        if (!state.playing) player.pause();
        player.setPlaybackRate(1);
      } catch {
        // 取流失败（版权限制、对方没绑账号等）：放弃这一轮，下次广播还会再试。
      } finally {
        syncing = false;
      }
      return;
    }

    // 同一首歌：先对齐播放态，再收拾进度偏差。
    if (state.playing && !player.playing) player.play();
    else if (!state.playing && player.playing) player.pause();

    const expected = followPositionNow() ?? positionOf(leader);
    // 读元素时钟而不是 timeupdate 刷新的 currentTime：后者最多差 250ms。
    const drift = player.preciseTime() - expected;
    const absDrift = Math.abs(drift);
    const now = performance.now();
    const settling = now < settleUntil;

    const seekThreshold = (settling ? FOLLOW_SETTLE_SEEK_MS : FOLLOW_SEEK_MS) / 1000;
    const cooldown = settling ? FOLLOW_SETTLE_COOLDOWN_MS : FOLLOW_SEEK_COOLDOWN_MS;

    // seek 刚下发时 currentTime 还是旧值，冷却期内别再动手，否则会连续 seek。
    if (now - lastFollowSeekAt < cooldown) {
      player.setPlaybackRate(1);
      return;
    }

    if (absDrift > seekThreshold) {
      // 稳定窗口内必须等本地真正出声：装载 / 缓冲期间 seek 会被吞掉或打断起播。
      if (settling && state.playing && !player.playing) {
        player.setPlaybackRate(1);
        return;
      }
      // 次数用完就先收手，避免缓冲不完成时在窗口里反复 seek。
      if (settling && settleSeeks >= FOLLOW_SETTLE_SEEK_LIMIT) {
        player.setPlaybackRate(1);
        return;
      }
      player.seek(expected);
      player.setPlaybackRate(1);
      lastFollowSeekAt = now;
      if (settling) settleSeeks += 1;
      return;
    }

    if (state.playing && absDrift > FOLLOW_DEADBAND_MS / 1000) {
      const adjust = Math.min(FOLLOW_TRIM_MAX, absDrift * FOLLOW_TRIM_GAIN);
      player.setPlaybackRate(drift > 0 ? 1 - adjust : 1 + adjust);
    } else {
      // 暂停中不做速率追赶：速率只对「正在走的进度」起作用。
      player.setPlaybackRate(1);
    }
  }

  /** 跟随某台设备播放（只读镜像：跟随期间的传输控制不转发给对方）。 */
  function follow(device: RemoteDevice): void {
    if (device.deviceId === selfId.value) return;

    const sourceId = resolveFollowSource(device.deviceId);
    const source = devices.value.find((item) => item.deviceId === sourceId) ?? device;

    /*
     * 防循环：源头正在跟随本机的话，先请它停止。双向互跟没有意义 ——
     * 两边都是镜像、谁都没有权威，有偏差时只会互相拉扯。
     */
    if (source.state?.following === selfId.value) void send(source.deviceId, 'unfollow');
    beginFollowing(source.deviceId);
    toast.success(
      sourceId === device.deviceId
        ? `已跟随「${source.name}」播放`
        : `「${device.name}」跟随的是「${source.name}」，已直接跟随源头`,
    );
  }

  /** 停止跟随。`quiet` 用于对方撤回请求时，不重复提示。 */
  function stopFollowing(quiet = false): void {
    if (!following.value) return;
    leaderMissingSince = null;
    followAnchor = null;
    lastFollowSeekAt = 0;
    settleUntil = 0;
    settleSeeks = 0;
    following.value = null;
    stopFollowWatch();
    stopClockRefresh();
    // 收尾：留着调速会得到一个「莫名快慢几个百分点」的播放器。
    player.setPlaybackRate(1);
    if (!quiet) toast.info('已停止跟随');
  }

  /**
   * 请对方跟随本机播放 —— 与 [follow] 相反的那个方向。
   *
   * 本机只把意图发出去，真正把自己设成跟随者的还是对方。
   */
  async function requestFollow(device: RemoteDevice): Promise<ControlResult> {
    // 防循环：本机正在跟随对方的话，先停掉。
    if (following.value === device.deviceId) stopFollowing(true);
    return control(device.deviceId, 'follow');
  }

  /** 请对方停止跟随本机。 */
  async function cancelFollow(device: RemoteDevice): Promise<ControlResult> {
    return control(device.deviceId, 'unfollow');
  }

  /**
   * 接管对方的播放（协议里的场景 A）。
   *
   * 发 `release` 只是「请了」——真正发生的是对方暂停自己、把队列 `transfer` 回本机。
   * 所以等的是回程：`transferSeq` 涨了才算成功，超时就如实说没交过来。
   */
  async function takeOver(device: RemoteDevice): Promise<boolean> {
    const seen = transferSeq.value;
    const result = await control(device.deviceId, 'release', undefined, true);
    if (result !== 'ok') {
      toast.info(
        result === 'offline' ? `「${device.name}」可能已离线` : '没发出去，检查一下网络',
      );
      return false;
    }

    const deadline = Date.now() + TAKE_OVER_MS;
    while (Date.now() < deadline) {
      if (transferSeq.value > seen) return true;
      await new Promise((resolve) => window.setTimeout(resolve, 100));
    }
    toast.info(`「${device.name}」没有把播放交过来，可能已离线`);
    return false;
  }

  /**
   * 把某一首直接投到另一台设备播放。
   *
   * 和 [takeOver] 是同一个 `transfer` 指令的两个方向：那边是「把你的队列
   * 接到我这」，这边是「把我这首送到你那」。队列里只放这一首、进度归零，
   * 对方收到后铺到自己的播放器上从 0 开始放。
   *
   * 本机先停：交出去之后本机还在响就是两个声音叠在一起；没交出去必须回滚，
   * 否则用户面对的是一个「看起来投过去了、其实一片安静」的界面。
   *
   * 传的是**完整的** `UnifiedTrack`，不是 `toRemoteTrack` 那份瘦身摘要 ——
   * 对方要拿它去取流，`artists` 必须是数组而不是拼好的字符串，`album` 也得
   * 是对象。摘要只够「看」，不够「放」。
   */
  async function castTrackTo(device: RemoteDevice, track: UnifiedTrack): Promise<ControlResult> {
    if (!device.deviceId || device.deviceId === selfId.value) return 'failed';

    /*
     * 它正在跟随本机的话，先让它别再跟。
     *
     * 跟随是**它在追本机的状态**：投一首歌过去它照做了，但下一轮漂移检查发现
     * 「我和本机放的不是同一首」，又把自己拽回本机那首 —— 用户看到的是
     * 「投送了，但它跳回去了」。协议里没有「踢掉跟随者」的指令，走的是给对方
     * 发 `unfollow`（和 `cancelFollow` 同一条）。
     */
    if (device.state?.following === selfId.value) {
      await control(device.deviceId, 'unfollow');
    }

    const wasPlaying = player.playing;
    player.pause();
    const result = await control(
      device.deviceId,
      'transfer',
      { queue: [track], index: 0, position: 0, playing: true },
      true,
    );
    if (result !== 'ok' && wasPlaying) player.play();
    return result;
  }

  // ---- 连接生命周期 ----

  async function connect(): Promise<void> {
    if (!auth.isAuthenticated || source) return;
    // 主动/自动重连都从这里进来，先把待执行的重建取消，避免双连接。
    clearSseRetry();

    let config: DesktopConfig;
    try {
      config = await window.sakura.getConfig();
    } catch {
      return;
    }

    const kind = localDeviceKind();
    const fallbackName =
      kind === 'macos'
        ? 'macOS 设备'
        : kind === 'linux'
          ? 'Linux 设备'
          : kind === 'windows'
            ? 'Windows 设备'
            : '未知设备';
    deviceName.value = config.deviceName || fallbackName;
    const events = new EventSource(
      connectApi.eventsPath({ deviceId: config.deviceId, name: deviceName.value, kind }),
    );
    source = events;

    events.addEventListener('hello', (event) => {
      try {
        handleHello(
          JSON.parse((event as MessageEvent).data) as {
            deviceId: string;
            devices: RemoteDevice[];
            serverNow: number;
          },
        );
        // 连接真正可用：重置退避，后续再断也从 1s 起。
        sseRetryAttempt = 0;
        clearSseRetry();
      } catch {
        // 帧格式不对就当没收到，等下一次广播。
      }
    });

    events.addEventListener('devices', (event) => {
      try {
        applyDevices(
          JSON.parse((event as MessageEvent).data) as {
            devices: RemoteDevice[];
            serverNow: number;
          },
        );
        // 跟随中：每收到一份新状态就比对一次（只有不一致才会动手）。
        void syncToLeader();
      } catch {
        // 同上。
      }
    });

    events.addEventListener('command', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as {
          from: string;
          action: string;
          payload: unknown;
        };
        void applyCommand(data);
      } catch {
        // 非法指令忽略。
      }
    });

    // 房间事件走同一条连接：解析后转给订阅者（`stores/room.ts`）。
    for (const name of ROOM_EVENTS) {
      events.addEventListener(name, (event) => {
        try {
          emitRoomEvent(name, JSON.parse((event as MessageEvent).data));
        } catch {
          // 帧格式不对就当没收到，等下一次广播。
        }
      });
    }

    events.onerror = () => {
      connected.value = false;
      error.value = '设备连接已断开，正在重连…';
      // 还在 CONNECTING：浏览器会自己重连，别插一脚。
      if (events.readyState !== EventSource.CLOSED) return;
      // 已彻底关闭（重连拿到 502/504/401 等非 200）：浏览器不会再来了，自己重建。
      if (source === events) source = null;
      events.close();
      scheduleSseRetry();
    };

    startReporting();
  }

  /** 取消待执行的重建（连接已建立或主动断开时）。 */
  function clearSseRetry(): void {
    if (sseRetryTimer !== undefined) {
      window.clearTimeout(sseRetryTimer);
      sseRetryTimer = undefined;
    }
  }

  function scheduleSseRetry(): void {
    if (sseRetryTimer !== undefined) return;
    const wait = SSE_RETRY_DELAYS_MS[Math.min(sseRetryAttempt, SSE_RETRY_DELAYS_MS.length - 1)];
    sseRetryAttempt += 1;
    sseRetryTimer = window.setTimeout(() => {
      sseRetryTimer = undefined;
      void reopenSse();
    }, wait);
  }

  /**
   * CLOSED 后重建连接。
   *
   * 先用一次轻量请求探会话：401/403 说明会话失效，交给登录流程，不能无限重试；
   * 其它失败（网关还没恢复）继续按退避重试。
   */
  async function reopenSse(): Promise<void> {
    if (source || !auth.isAuthenticated) return;
    try {
      await connectApi.time();
    } catch (caught) {
      if (caught instanceof ApiError && (caught.status === 401 || caught.status === 403)) return;
      scheduleSseRetry();
      return;
    }
    await connect();
    // 例如配置读取失败：连接没建起来，继续退避。
    if (!source) scheduleSseRetry();
  }

  function disconnect(): void {
    clearSseRetry();
    sseRetryAttempt = 0;
    source?.close();
    source = null;
    stopStateWatch?.();
    stopStateWatch = null;
    stopSeekWatch?.();
    stopSeekWatch = null;
    stopVolumeWatch?.();
    stopVolumeWatch = null;
    if (volumeReportTimer !== undefined) {
      window.clearTimeout(volumeReportTimer);
      volumeReportTimer = undefined;
    }
    if (driftTimer !== undefined) {
      window.clearInterval(driftTimer);
      driftTimer = undefined;
    }
    baseline = null;
    lastDriftReportAt = -Infinity;
    stopFollowWatch();
    stopClockRefresh();
    following.value = null;
    leaderMissingSince = null;
    followAnchor = null;
    lastFollowSeekAt = 0;
    settleUntil = 0;
    settleSeeks = 0;
    player.setPlaybackRate(1);
    remoteQueues.value = {};
    queueAskedAt.clear();
    connected.value = false;
    selfId.value = '';
    devices.value = [];
    error.value = '';
  }

  async function reconnect(): Promise<void> {
    disconnect();
    await connect();
  }

  /** 改设备名：名字随连接带上服务端，所以要重连一次。 */
  async function rename(next: string): Promise<boolean> {
    const name = next.trim().slice(0, NAME_MAX);
    if (!name || name === deviceName.value) return false;

    try {
      await window.sakura.updateConfig({ deviceName: name });
    } catch {
      toast.error('改名失败，请稍后再试');
      return false;
    }
    deviceName.value = name;
    await reconnect();
    toast.success('设备名已更新');
    return true;
  }

  /**
   * 控制另一台设备：本机只发指令，音频仍由那台设备自己拉。
   *
   * 网关回 `ok` 只代表「已经写进那条连接」，不代表对方还在——所以要等一个送达确认。
   * 被遥控的设备执行完会立刻补报状态，因此「它的 positionAt 变了」就是最可靠的证据。
   */
  async function control(
    target: string,
    action: CommandAction,
    payload?: unknown,
    /** 调用方自己处理结果时不弹提示（避免「没响应」和它自己的说明叠两条）。 */
    silent = false,
  ): Promise<ControlResult> {
    const known = devices.value.find((item) => item.deviceId === target);
    const before = known?.state?.positionAt ?? null;
    const label = known?.name ?? '目标设备';

    try {
      await post(target, action, payload);
    } catch (caught) {
      if (!silent) toast.error(caught instanceof Error ? caught.message : '控制失败');
      return 'failed';
    }

    // 接管是一个往返（release → 对端回传 transfer），确认交给回程那一步；
    // takeSeat 也不改播放进度，用 positionAt 判断「有没有响应」只会误报。
    if (action === 'release' || action === 'takeSeat') return 'ok';

    // 等确认：对方执行完会立刻补报状态，`positionAt` 变了就是它真的动了。
    const deadline = Date.now() + COMMAND_ACK_MS;
    while (Date.now() < deadline) {
      const current = devices.value.find((item) => item.deviceId === target);
      if (!current) {
        if (!silent) toast.info(`「${label}」已离线`);
        return 'offline';
      }
      const after = current.state?.positionAt ?? null;
      // 目标本来空闲（从没上报过状态）：现在有状态了，就是它执行并补报过。
      if (after !== null && (before === null || after > before)) return 'ok';
      await new Promise((resolve) => window.setTimeout(resolve, COMMAND_ACK_POLL_MS));
    }

    if (!silent) toast.info(`「${label}」没有响应，可能已离线`);
    return 'noResponse';
  }

  return {
    selfId,
    deviceName,
    devices,
    connected,
    error,
    serverOffset,
    selfDevice,
    others,
    onlineOthers,
    othersPlaying,
    following,
    remoteQueues,
    positionOf,
    connect,
    disconnect,
    reconnect,
    /** 手动补报一次本机状态（正常情况由内部的稀疏上报覆盖）。 */
    report,
    /** 只发指令、不等回执（返回是否送达）。 */
    send,
    control,
    takeOver,
    castTrackTo,
    requestQueue,
    controlQueue,
    follow,
    stopFollowing,
    requestFollow,
    cancelFollow,
    rename,
  };
});
