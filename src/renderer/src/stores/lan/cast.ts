import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';
import type { CastNowPlaying, CastRenderer } from '@shared/ipc';
import type { UnifiedTrack } from '@/api/types';
import { useToast } from '@/composables/useToast';
import { usePlayerStore } from '@/stores/player';
import { toInput } from '@/stores/lan/dlna';
import { EvidenceBook } from './evidence';
import { createFanoutOutput, isGroupOutput } from './fanout';
import type { RemoteOutput, RemoteStatus } from './output';
import { createLanPoller, createScanGate } from './polling';
import {
  busyOwner,
  confirmTakeover,
  deviceHost,
  isFree,
  registerStopper,
  setBusy,
  stopOwner,
} from './occupancy';
import { resumeAt } from './resume';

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

/**
 * 音量轮询间隔。
 *
 * 比状态轮询慢：遥控器调音量不像拖进度那么密集，2 秒足够跟上。
 * 和 DLNA 保持一致，两个协议的界面刷新节奏不该有明显差别。
 */
const VOLUME_POLL_MS = 2000;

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

  /**
   * 正在投放的设备 id 列表（空数组 = 没在投）。
   *
   * 与 DLNA 对齐：支持「同一首歌同时投到多台」。第一个是主设备，
   * 单设备时代的读法（`activeId`）都取它。
   */
  const activeIds = ref<string[]>([]);

  /*
   * 向跨协议登记表报备：这些设备现在归 Cast 独占。
   *
   * Cast 的 `activeIds` 是设备 id（TXT 里的 id 或 `address:port`），
   * 不是纯 IP，所以要查回 `renderers` 转成 host 再登记。
   */
  watch(activeIds, (ids) => {
    const hosts = ids
      .map((id) => deviceHost(renderers.value.find((r) => r.id === id) ?? {}))
      .filter((h): h is string => !!h);
    setBusy('cast', hosts);
  });

  /*
   * 注册「按 host 退出」。
   *
   * 别的协议想抢这台设备时，`occupancy` 会回调这里让我们先退。
   * Cast 的 id 不是 host，要反查 `renderers` 找到对应那台的 id。
   */
  registerStopper('cast', async (host) => {
    const device = renderers.value.find((r) => deviceHost(r) === host);
    if (device && activeIds.value.includes(device.id)) await release(device.id);
  });

  /** 主设备 id：第一个选中的那台。 */
  const activeId = computed<string | null>(() => activeIds.value[0] ?? null);
  /** 正在投放的曲目（本地记录，设备回读只有标题）。 */
  const castingTrack = ref<{ title: string; artists: string; cover: string | null } | null>(null);

  /** 各设备的状态，key 是设备 id。 */
  const statuses = ref<Record<string, CastNowPlaying>>({});

  /**
   * 已经**断开**（意外退出）的设备 id。
   *
   * 和「播完」分开记：断开之后 `statuses` 里没数据了，`stopped`
   * 只能返回 false，播放器既不会切歌也不会退出——就卡在那儿。
   *
   * 记在这里，`outputFor().lost` 读到就交给播放器彻底退出投放。
   */
  const lostIds = ref<Set<string>>(new Set());

  /*
   * 订阅「会话异常结束」。
   *
   * 设备意外退出时主进程会推这个事件。这里做三件事：
   *   1. 弹 toast 告诉用户为什么停了
   *   2. 把这台从 `activeIds` 摘掉（卡片立刻回到「投放」按钮）
   *   3. 删掉它的 status 缓存
   *
   * 不调 `release()`：主进程那边会话已经没了，再发 stop 是打空。
   *
   * **位置必须在 `statuses` 定义之后**：回调里用到了它，
   * 放到前面虽然类型检查能过（闭包延迟求值），但事件早到时
   * 会撞上 `const` 的 TDZ。
   */
  window.sakura.cast.onSessionEnded((id, reason) => {
    // 只对正在投的设备提示：已经退出过的设备断开会推一堆无用的 toast
    if (activeIds.value.includes(id)) {
      // 走全局 toast，不在设备卡片里显示
      toast.error(`设备意外断开：${reason}`);
      /*
       * 先标记断开，再摘 `activeIds`。
       *
       * `outputFor().lost` 要靠这个标记，而 `activeIds` 一变，
       * `alive` 立刻是 false，播放器那边的分支会先看到「设备不在了」。
       */
      lostIds.value = new Set([...lostIds.value, id]);
      activeIds.value = activeIds.value.filter((item) => item !== id);
    }
    delete statuses.value[id];
  });

  /**
   * 正在投送中的设备。
   *
   * **按设备分，不能用一个全局布尔**：多台一起放时 `fanout.playTrack`
   * 会并发给每台各调一次 `castTrack`，全局锁会让第二台直接失败。
   * DLNA 那边是同一个坑，两处必须一致。
   */
  const castingIds = ref(new Set<string>());

  /** 有没有任何一台正在投送中（按钮禁用状态用）。 */
  const casting = computed(() => castingIds.value.size > 0);
  const lastRoute = ref<'direct' | 'proxy' | null>(null);

  /**
   * 每台设备「这一首」的播放证据。
   *
   * Cast 接收器在 `IDLE` 时也会把 `currentTime` 归 0，和 DLNA 电视播完
   * 归零是同一类问题，所以共用同一份判定。
   */
  const book = new EvidenceBook();

  const hasDevices = computed(() => renderers.value.length > 0);
  const activeRenderer = computed(
    () => renderers.value.find((item) => item.id === activeId.value) ?? null,
  );
  const activeState = computed<CastNowPlaying | null>(() =>
    activeId.value ? (statuses.value[activeId.value] ?? null) : null,
  );
  /** 投送中且确实在放（与 DLNA 对齐：必须主设备报 PLAYING）。 */
  const isCasting = computed(() => activeState.value?.state === 'PLAYING');

  /** 同步开关；由 DevicesView 在配置变化时调用。 */
  function setEnabled(next: boolean): void {
    if (enabled.value === next) return;
    enabled.value = next;
    if (!next) {
      /*
       * 关掉时如果这些设备正接管播放器，先解除接管：
       * 否则 `player.remote` 还指着它们，控制条停在远端模式，
       * 但设备列表已经清空——用户既看不到设备，也停不掉声音。
       *
       * 用 `targets` 判断而不是 `id`：多设备时 `remote.id` 是合成值。
       */
      if (player.remote?.targets.some((id) => activeIds.value.includes(id))) {
        void player.detachRemote(false);
      }

      stopPolling();
      volumePoller.stop();
      renderers.value = [];
      statuses.value = {};
      activeIds.value = [];
      castingTrack.value = null;
      lastRoute.value = null;
      scanned.value = false;
      book.clear();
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
       * 扫到设备就开始跟音量。
       *
       * 音量轮询的 `targets` 读的是 `renderers`，列表空时每轮都跳过。
       * 扫描是唯一会填充列表的地方，所以启动点放在这里最可靠。
       */
      if (found.length > 0) volumePoller.start();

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
  const ensureScanned = createScanGate(scanned, scan);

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
   * 把当前播放的歌投到一组设备。
   *
   * 单台时行为与以前一致；多台时合成一个远端输出交给 `player`，
   * 切歌、暂停、进度、音量都沿用同一套逻辑。
   */
  async function castCurrent(deviceIds: string | string[]): Promise<boolean> {
    const track = player.current;
    if (!track) {
      toast.error('当前没有在放的歌');
      return false;
    }
    const ids = (Array.isArray(deviceIds) ? deviceIds : [deviceIds]).filter(Boolean);
    if (ids.length === 0) return false;

    /*
     * 重新投这些设备时清掉「断开」标记。
     *
     * 标记是给播放器看的「别切歌，退出投放」信号。不清的话，
     * 用户重连成功之后 `lost` 仍然是 true，播放器会立刻又退出。
     */
    if (ids.some((id) => lostIds.value.has(id))) {
      const next = new Set(lostIds.value);
      for (const id of ids) next.delete(id);
      lostIds.value = next;
    }

    /*
     * 先问一句：这些设备里有没有正被别的协议占着的？
     *
     * 一台小米电视同时支持三个协议，用户可能在妙播上放着，又想用
     * Cast 推。直接抢会让老会话断得莫名其妙，所以问清楚再动手。
     */
    if (!(await confirmTakeovers('cast', ids))) return false;

    /*
     * 走 attachRemote 而不是直接 castTrack：设备接管本机播放器后，
     * 控制条的播放/暂停/进度/切歌都会转给它，而不是各放各的。
     */
    const attached = await player.attachRemote(outputFor(ids));
    if (!attached) {
      /*
       * **把刚建立的会话收掉。**
       *
       * `attachRemote` 内部已经逐台 `playTrack` → `castTrack` 建好了
       * 会话（设备的接收器真的被 LOAD 了）。直接返回的话：
       * 会话留在主进程、设备继续播，而 `activeIds` 没设、卡片显示
       * 「未投放」——用户看到的和实际状态不一致。
       *
       * 收掉之后「投放失败」的提示和设备的真实状态就对上了。
       */
      await Promise.all(
        ids.map(async (item) => {
          try {
            await window.sakura.cast.release(item);
          } catch { /* 会话可能本来就没建起来 */ }
          delete statuses.value[item];
        }),
      );
      return false;
    }
    return true;
  }

  /**
   * 多设备投送前的接管检查。
   *
   * 逐台问，任何一台被拒绝就整体中止——多设备投放是「一起听」的
   * 语义，少一台和用户点的按钮预期不符。
   */
  async function confirmTakeovers(protocol: string, ids: string[]): Promise<boolean> {
    for (const id of ids) {
      const device = renderers.value.find((r) => r.id === id);
      const host = deviceHost(device ?? {});
      const name = device?.name || id;
      if (!(await confirmTakeover(protocol, host, name))) {
        console.log('[Cast] 用户取消接管:', name);
        return false;
      }
      const owner = busyOwner(host);
      if (owner && owner !== protocol) {
        console.log(`[Cast] 让 ${owner} 退出 ${name}`);
        await stopOwner(host!, owner);
      }
    }
    return true;
  }

  /** 投一首指定的歌。 */
  async function castTrack(deviceId: string, track: UnifiedTrack): Promise<boolean> {
    const input = toInput(track);
    if (!input) {
      toast.error('这首歌没有可用的音频来源');
      return false;
    }
    // 锁按设备分：多台一起放时并发进来，全局锁会把第二台挡掉。
    if (castingIds.value.has(deviceId)) return false;

    castingIds.value.add(deviceId);
    try {
      // 新歌重置证据：上一首的最远进度留着，会让新歌一开播就被判成播完。
      book.reset(deviceId, track.durationMs / 1000);
      const result = await window.sakura.cast.cast(deviceId, input, player.quality);
      /*
       * 记进投放集合。已经在投的别的设备要留着——多设备投放时
       * `playTrack` 会对每台各调一次 `castTrack`，整体覆盖的话
       * 第一台刚记上就被第二台挤掉，结果只有最后一台有状态。
       */
      if (!activeIds.value.includes(deviceId)) {
        activeIds.value = [...activeIds.value, deviceId];
      }
      lastRoute.value = result.route;
      castingTrack.value = {
        title: input.title,
        artists: input.artist,
        cover: input.cover,
      };
      // 投送成功立刻拉一次状态，别让界面空一个轮询周期。
      await refresh(deviceId);
      startPolling();
      /*
       * **这里不弹成功提示。**
       *
       * 多设备投送时 `fanout.playTrack` 会并发给每台调一次，
       * 三台设备就弹三个 toast，叠在一起看不清。
       *
       * 成功提示由上层（`castCurrent` / 卡片）统一给一次。
       * 失败仍然在这里弹——那是每台各自的问题，用户需要知道是哪台。
       */
      return true;
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : '投放失败');
      return false;
    } finally {
      castingIds.value.delete(deviceId);
    }
  }

  /** 读一台设备的状态。 */
  async function refresh(deviceId: string): Promise<void> {
    try {
      const status = await window.sakura.cast.status(deviceId);
      if (status) {
        // 先记证据再发布：`output.stopped` 读的就是这份证据。
        book.note(deviceId, {
          state: status.state,
          positionSeconds: status.positionSeconds,
          durationSeconds: status.durationSeconds,
        });
        /*
         * **直接改属性，不要整体替换对象。**
         *
         * `statuses.value = { ...statuses.value, [id]: status }` 是读-改-写。
         * 多台并发 `refresh`（投送多台、轮询同一轮）时，两个调用都可能
         * 在 `await window.sakura.cast.status()` 处挂起，醒来后各自拿着
         * **旧的**快照展开再赋值——后写的把先写的整台设备抹掉。
         *
         * 被抹掉的那台 `statuses[id]` 变成 undefined，卡片显示「未投放」，
         * 而设备其实在正常播放。DLNA 那边同款问题，用户看到的就是
         * 「一台在放，另一台不在放」。
         */
        statuses.value[deviceId] = status;
      }
      poller.succeed(deviceId);
    } catch {
      poller.fail(deviceId);
    }
  }

  /**
   * 一台设备连续失败到阈值：把它从投放集合里摘掉。
   *
   * 不摘的话它会一直挂在 `activeIds` 里却不再被轮询，状态停在最后一帧，
   * 界面显示「播放中」但设备其实已经断了。其余设备继续放。
   */
  function dropDevice(deviceId: string, silent = false): void {
    if (!activeIds.value.includes(deviceId)) return;
    const name = renderers.value.find((item) => item.id === deviceId)?.name ?? '设备';

    /*
     * 标记「断开」。
     *
     * `silent=true` 是用户主动退出这台，不算断开——那时候播放器
     * 会正常走 `removeRemoteTarget`，不需要额外的退出信号。
     *
     * `silent=false` 是轮询连续失败（`onGiveUp`），这才是「意外退出」。
     *
     * **必须和 DLNA 的 `dropRenderer` 保持一致。**
     * 之前这里漏了这一步：设备断线被轮询摘掉后 `lost` 仍是 false，
     * 而 `stopped` 在状态被删后返回 true（见 `outputFor`），
     * 播放器于是把它当成「这首放完了」，继续切下一首——
     * 正是 MiPlay 那边修过的同一个毛病。
     *
     * **顺序：先标 `lost`，再摘 `activeIds`。**
     * `activeIds` 一变，`alive` 立刻是 false，播放器那边的分支
     * 会先看到「设备不在了」。
     */
    if (!silent) {
      lostIds.value = new Set([...lostIds.value, deviceId]);
    }

    activeIds.value = activeIds.value.filter((id) => id !== deviceId);
    book.forget(deviceId);

    /*
     * 把设备从 player 正在用的 fanout 组里摘掉。
     *
     * 只清 activeIds 的话，`player.remote` 还指着那个 fanout 组——里面的
     * child 永远 refresh 失败，但 player 不知道组里已经空了：顶栏 chip
     * 不消、点击播放还对着空气发指令。
     *
     * 注意：手动从卡片电源键移除时（silent=true），fanout.remove 会先调
     * onChildLost 回调进来，此时 activeIds 已经 filter 过一次，再进来
     * 第一行就 return，不会循环。
     */
    const remote = player.remote;
    if (remote && isGroupOutput(remote)) {
      // fanout.remove 可能已经被调用过（比如手动 remove 触发 onChildLost
      // 进来时），这里加个 has 判断防重复。
      if (remote.has(deviceId)) remote.remove(deviceId);
      if (remote.children.length === 0) {
        void player.detachRemote(false);
      }
    } else if (remote && remote.id === deviceId) {
      void player.detachRemote(false);
    }

    if (activeIds.value.length === 0) {
      castingTrack.value = null;
      lastRoute.value = null;
      stopPolling();
    }
    if (!silent) toast.error(`「${name}」没有响应，已从投放中移除`);
  }

  /**
   * 状态轮询。
   *
   * `restartOnStart: true`：Cast 的状态是设备推过来的，重投一首后立刻重设
   * 相位，能让第一次读更早发生（DLNA 那边相反，见 `polling.ts`）。
   *
   * `targets` 只给正在投放的设备：在放什么、进度只有它们才有意义。
   * **音量走另一个表**，见下面的 `volumePoller`。
   */
  const poller = createLanPoller({
    intervalMs: POLL_MS,
    maxFailures: MAX_POLL_FAILURES,
    restartOnStart: true,
    targets: () => activeIds.value,
    tick: refresh,
    onGiveUp: dropDevice,
  });

  /**
   * 音量轮询。
   *
   * 和 DLNA 同一个理由：用户调音量最常见的场景是**没在投放的时候**
   * （拿遥控器/手机 App 调电视音量），那时 `activeIds` 是空的，上面那个
   * poller 什么都不做，界面音量就永远停在旧值。
   *
   * Cast 的 `status` 一次就带回 volume + muted，所以直接复用同一条查询。
   *
   * 只问「没在投放」的设备：正在投放的已经由上面的 `refresh` 每轮读了，
   * 这里再读一遍等于把同一台设备每秒问两遍。
   */
  const volumePoller = createLanPoller({
    intervalMs: VOLUME_POLL_MS,
    maxFailures: Number.POSITIVE_INFINITY,
    restartOnStart: false,
    targets: () =>
      renderers.value
        .filter((item) => !activeIds.value.includes(item.id))
        // 被别的协议占着的设备不要碰（见 occupancy.ts）
        .filter((item) => isFree('cast', deviceHost(item)))
        .map((item) => item.id),
    tick: async (deviceId) => {
      try {
        const status = await window.sakura.cast.status(deviceId);
        if (status) {
          // 只更新音量/静音，不碰播放状态：这台可能根本没在投。
          const current = statuses.value[deviceId];
          if (current) {
            // 逐键赋值，避免并发读-改-写把别的设备抹掉（见 refresh 的说明）。
            statuses.value[deviceId] = {
              ...current,
              volume: status.volume,
              muted: status.muted,
            };
          } else {
            statuses.value[deviceId] = status;
          }
        }
      } catch {
        // 读不到不是掉线，静默跳过。
      }
    },
  });

  const startPolling = (): void => poller.start();
  const stopPolling = (): void => poller.stop();

  /**
   * 广播播放到所有投放中的设备。
   *
   * **必须并发，不能 `for` 串行。**
   *
   * 串行时每台的 `await` 要等上一台的 IPC + CASTV2 往返（几十到
   * 几百毫秒）走完才发下一条。三台设备就能差出半秒以上——
   * 用户按一下播放，几台设备先后响起来，听起来是「卡顿」。
   *
   * `seek` 早就改成并发了，这里之前漏了，同一个文件里两种风格。
   */
  async function play(): Promise<void> {
    const ids = [...activeIds.value];
    if (ids.length === 0) return;
    await Promise.all(
      ids.map(async (id) => {
        try {
          await window.sakura.cast.play(id);
          await refresh(id);
        } catch (caught) {
          toast.error(caught instanceof Error ? caught.message : '播放失败');
        }
      }),
    );
  }

  /** 广播暂停到所有投放中的设备。并发理由同 `play`。 */
  async function pause(): Promise<void> {
    const ids = [...activeIds.value];
    if (ids.length === 0) return;
    await Promise.all(
      ids.map(async (id) => {
        try {
          await window.sakura.cast.pause(id);
          await refresh(id);
        } catch (caught) {
          toast.error(caught instanceof Error ? caught.message : '暂停失败');
        }
      }),
    );
  }

  /**
   * 播放/暂停切换。
   *
   * **判定用「任一在播」而不是主设备。**
   *
   * 原来读 `activeState`，那是 `statuses[activeIds[0]]`——只看第一台。
   * 多设备时第一台可能因为刚投送还在 `BUFFERING`，或者它先掉队了，
   * 于是用户按暂停却变成了播放，按播放又变成暂停，来回跳。
   *
   * 和 `fanout.mergeStatus` 的取舍一致：只要还有一台在响，
   * 这次点击的语义就是「暂停」。
   */
  async function toggle(): Promise<void> {
    const anyPlaying = activeIds.value.some(
      (id) => statuses.value[id]?.state === 'PLAYING',
    );
    if (anyPlaying) await pause();
    else await play();
  }

  /**
   * 广播 seek 到所有投放中的设备。
   *
   * ## 必须是并发，不能 `for` 串行
   *
   * 原来这里是：
   *
   *     for (const id of activeIds.value) { await seek(id) }
   *
   * 每台的 `await` 要等上一台的 IPC + CASTV2 往返（几十到几百毫秒）
   * 走完才发下一条。三台设备就能差出半秒以上，用户听到的正是
   * 「拖一下进度条，几台设备各走各的」。
   *
   * 改成先全部发起、再一起等：所有 `SEEK` 压在同一批微任务里
   * 交给主进程，各设备收到的时刻只差 IPC 调度的那点抖动。
   *
   * 注意 Cast 和 DLNA 一样，设备自己拉流、自己解码，我们手里没有
   * 时间基准可下发，所以能做的只是「让指令同时到达」。
   */
  async function seek(seconds: number): Promise<void> {
    const ids = [...activeIds.value];
    if (ids.length === 0) return;
    const pending = ids.map(async (id) => {
      try {
        await window.sakura.cast.seek(id, seconds);
        await refresh(id);
      } catch (caught) {
        toast.error(caught instanceof Error ? caught.message : '调整进度失败');
      }
    });
    await Promise.all(pending);
  }

  async function setVolume(deviceId: string, level: number): Promise<void> {
    try {
      await window.sakura.cast.setVolume(deviceId, level);
      // 本地先记下来，免得滑杆在下一轮状态回来前弹回去。
      // 逐键赋值：整体替换在并发写时会互相覆盖（见 refresh 的说明）。
      const current = statuses.value[deviceId];
      if (current) {
        statuses.value[deviceId] = { ...current, volume: level };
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
        statuses.value[deviceId] = { ...current, muted };
      }
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : '切换静音失败');
    }
  }

  /* ---------------- 远端输出适配器 ---------------- */

  /**
   * 把一台或多台 Cast 设备包装成 `player` 能用的远端输出。
   *
   * 与 DLNA 的实现对应，只是底层换成 CASTV2。Cast 的音量是 0..1，
   * 这里统一换算成 0–100，让 `player` 只面对一种刻度。
   *
   * 多台时交给 `createFanoutOutput` 合并——`player` 仍然只看到「一台设备」。
   */
  function outputFor(deviceIds: string | string[]): RemoteOutput {
    const ids = (Array.isArray(deviceIds) ? deviceIds : [deviceIds]).filter(Boolean);
    const children = ids.map((id) => singleOutputFor(id));
    if (children.length === 1) return children[0];

    // 名字由 `createFanoutOutput` 动态算：组里随时可能再加一台。
    return createFanoutOutput(children, { onChildLost: dropDevice });
  }

  /** 单台设备的远端输出。 */
  function singleOutputFor(deviceId: string): RemoteOutput {
    const device = renderers.value.find((item) => item.id === deviceId);
    let released = false;

    return {
      id: deviceId,
      label: device?.name ?? 'Cast 设备',
      targets: [deviceId],

      async playTrack(track: UnifiedTrack, startSeconds: number): Promise<boolean> {
        const ok = await castTrack(deviceId, track);
        if (!ok) return false;
        /*
         * 从中间开始：与 DLNA 同一套可靠续播。
         *
         * 接收器在 `IDLE` → `BUFFERING` 之间收到的 SEEK 会被直接丢弃，
         * 所以投完只发一次基本等于没发——声音从 0 开始。`resumeAt` 会读
         * `currentTime` 反复校正，直到真的到位。
         */
        if (startSeconds > 1) {
          const result = await resumeAt(
            startSeconds,
            {
              position: async () => {
                const status = await window.sakura.cast.status(deviceId);
                return status?.positionSeconds ?? null;
              },
              seek: async (seconds) => {
                await window.sakura.cast.seek(deviceId, seconds);
              },
            },
            { cancelled: () => !activeIds.value.includes(deviceId) },
          );
          if (!result.ok) {
            console.warn(
              `[cast] 续播定位未确认（${result.tries} 轮，目标 ${Math.floor(startSeconds)}s，实际 ${result.position ?? '未知'}）`,
            );
          }
          await refresh(deviceId);
        }
        return true;
      },

      async pause(): Promise<void> {
        try {
          await window.sakura.cast.pause(deviceId);
        } catch (caught) {
          toast.error(caught instanceof Error ? caught.message : '暂停失败');
        }
      },

      async resume(): Promise<void> {
        try {
          await window.sakura.cast.play(deviceId);
        } catch (caught) {
          toast.error(caught instanceof Error ? caught.message : '继续播放失败');
        }
      },

      async seek(seconds: number): Promise<void> {
        try {
          await window.sakura.cast.seek(deviceId, seconds);
        } catch (caught) {
          toast.error(caught instanceof Error ? caught.message : '调整进度失败');
        }
      },

      status(): RemoteStatus | null {
        const state = statuses.value[deviceId];
        if (!state) return null;
        return {
          playing: state.state === 'PLAYING',
          position: state.positionSeconds,
          duration: book.durationOf(deviceId, state.durationSeconds),
          hasMedia: state.hasMedia,
          state: state.state,
        };
      },

      /**
       * 读一次最新状态。
       *
       * store 自己已经在轮询，这里不再发请求，直接交出现有数据，
       * 避免同一台设备被问两遍。
       */
      async refresh(): Promise<boolean> {
        return statuses.value[deviceId] !== undefined;
      },

      /**
       * 设备已经把这一个放完了。
       *
       * 与 DLNA 用同一份判定：接收器在 `IDLE` 时同样会把 `currentTime` 归零，
       * 只读「此刻的值」永远判不出播完。
       */
      get stopped(): boolean {
        const state = statuses.value[deviceId];
        if (!state) return false;
        return book.ended(deviceId, {
          state: state.state,
          positionSeconds: state.positionSeconds,
          durationSeconds: state.durationSeconds,
        });
      },

      async setVolume(level: number): Promise<void> {
        await setVolume(deviceId, level / 100);
      },

      async setMuted(mute: boolean): Promise<void> {
        await setMuted(deviceId, mute);
      },

      get volume(): number | null {
        const state = statuses.value[deviceId];
        // Cast 的 0..1 换成 0–100，和 DLNA 对齐。
        return state ? Math.round(state.volume * 100) : null;
      },

      /**
       * 还在投放集合里吗。
       *
       * 被 `dropDevice` 摘掉、或用户单独退出这台之后返回 false，
       * 多设备输出据此把它排除出「还有人在放」的判断。
       */
      get alive(): boolean {
        return activeIds.value.includes(deviceId);
      },

      /**
       * 设备断开（不是播完）。
       *
       * Cast 的 `stopped` 在无状态时返回 `false`，所以不会像 MiPlay
       * 那样无限切歌；但设备已经没了，播放器该退出投放而不是
       * 继续对着一个死会话轮询。
       */
      get lost(): boolean {
        return lostIds.value.has(deviceId);
      },

      get muted(): boolean {
        return statuses.value[deviceId]?.muted === true;
      },

      async release(): Promise<void> {
        if (released) return;
        released = true;
        /*
         * 只把自己从投放集合里摘掉，不动别的设备。
         *
         * 多设备投放时 `fanout.release()` 会逐台调这里；如果每次都
         * `stopPolling()` + 清空集合，第一台就把整组拆了，剩下几台
         * 的停止指令也不会再发出去。
         */
        activeIds.value = activeIds.value.filter((id) => id !== deviceId);
        if (activeIds.value.length === 0) {
          stopPolling();
          castingTrack.value = null;
          lastRoute.value = null;
        }
        try {
          await window.sakura.cast.release(deviceId);
        } catch {
          // 设备可能已经断开，退出投放不需要报错打扰用户。
        }
        book.forget(deviceId);
        // 清掉这台的状态缓存，避免下次再投同一台时界面闪一下旧值。
        const next = { ...statuses.value };
        delete next[deviceId];
        statuses.value = next;
      },
    };
  }

  /**
   * 退出投放：停掉所有设备上的接收器。
   *
   * @param id 只退这一台；不传则退出全部
   */
  async function release(id?: string): Promise<void> {
    const all = [...activeIds.value];
    if (all.length === 0) return;
    // 指定了 id 但它不在投放列表里 → 什么都不做（见 miplay.release 的说明）
    if (id !== undefined && !all.includes(id)) return;
    const ids = id ? all.filter((item) => item === id) : all;
    if (ids.length === 0) return;
    const remaining = all.filter((item) => !ids.includes(item));
    const single = id !== undefined && remaining.length > 0;

    /*
     * 正在接管播放器时交给 `player` 收尾，**收完直接返回**。
     *
     * 两条子路径都由 player 侧完整处理了「停设备 + 清状态」：
     *
     *   - 只退一台 → `removeRemoteTarget` → `child.release()`
     *     （`outputFor().release()` 里已经发 stop、摘 activeIds、删 statuses）
     *   - 全退     → `detachRemote` → `fanout.release()` → 每台 `child.release()`
     *
     * 之前这里收完还往下走，又发了一遍 `window.sakura.cast.release()`
     * ——同一台设备收到两条 Stop。设备端第二条会报错，日志里一片红，
     * 而且 `activeIds.value = remaining` 是在 `outputFor.release()`
     * 已经改过 `activeIds` 之后才执行的，拿的是**进函数时的旧快照**，
     * 会把中途新加的设备覆盖掉。
     *
     * 用 `targets` 判断而不是 `id`：多设备时 `remote.id` 是合成值。
     */
    if (player.remote?.targets.some((item) => ids.includes(item))) {
      if (!single) stopPolling();
      if (single) {
        /*
         * 只退一台：`removeRemoteTarget` 只摘那一台，其余继续放。
         * 不能走 `detachRemote`——那会把还在放的设备一起停掉。
         */
        for (const item of ids) {
          await player.removeRemoteTarget(item).catch(() => { /* 已摘 */ });
        }
      } else {
        await player.detachRemote(false);
      }
      return;
    }

    stopPolling();

    // 并发停：串行要等好几轮往返，用户点完设备还在响。
    await Promise.all(
      ids.map(async (item) => {
        try {
          await window.sakura.cast.release(item);
        } catch {
          // 设备可能已经断开，退出投放不需要报错打扰用户。
        }
        book.forget(item);
      }),
    );

    activeIds.value = remaining;
    if (remaining.length === 0) {
      castingTrack.value = null;
      lastRoute.value = null;
    }
    const next = { ...statuses.value };
    for (const item of ids) delete next[item];
    statuses.value = next;
  }

  /**
   * 离开设备页时清理定时器。
   *
   * **正在投放时不能停状态轮询**：它是投放期间唯一的状态来源。
   * 设备自己调了音量、或者播完了该切下一首，全靠它发现。停了之后
   * 界面就冻在最后一帧，只有切歌才「突然」同步一次。
   *
   * 音量轮询只管「设备卡片上那个数字」，不在设备页就看不见，可以停。
   */
  function dispose(): void {
    volumePoller.stop();
    if (activeIds.value.length > 0) return;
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
    activeIds,
    castingTrack,
    statuses,
    castingIds,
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

    // 远端输出：交给 player 接管时用
    outputFor,

    dispose,
  };
});
