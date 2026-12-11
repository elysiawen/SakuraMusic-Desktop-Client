import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';
import type { MiPlayRenderer, MiPlayRuntimeStatus } from '@shared/ipc';
import { useToast } from '@/composables/useToast';
import { usePlayerStore } from '@/stores/player';
import type { RemoteOutput, RemoteStatus } from './output';
import type { UnifiedTrack } from '@/api/types';
import { createLanPoller } from './polling';
import {
  busyOwner,
  confirmTakeover,
  deviceHost,
  registerStopper,
  setBusy,
  stopOwner,
} from './occupancy';
import { createFanoutOutput } from './fanout';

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
    if (!next && activeIds.value.length > 0) {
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

  /**
   * 正在投送的设备 id 列表（空数组 = 没在投）。
   *
   * **多设备支持的关键改动。**
   *
   * 之前是 `ref<string | null>` 单值，注释写「多设备组播是后续扩展」。
   * 现在改成数组，配合 `createFanoutOutput` 把多台设备合成一个 `RemoteOutput`，
   * `player` 仍然只看到「一台设备」。
   *
   * 顺序有意义：第一个是**主设备**，`activeId` 取它。
   * 主设备决定控制条的进度、`stopped` 判定等单设备语义。
   */
  const activeIds = ref<string[]>([]);

  /** 主设备 id：第一个选中的那台。没在投时为 null。 */
  const activeId = computed<string | null>(() => activeIds.value[0] ?? null);

  /** 各设备的运行期状态（兜底轮询缓存）。 */
  const statuses = ref<Record<string, MiPlayRuntimeStatus>>({});

  /*
   * 订阅设备侧音量变化。
   *
   * 设备用遥控器/旋钮改音量时会推 `0x0022 NOTIFY`，主进程解出来立刻
   * 发这个事件。收到就合并进 `statuses`——卡片和底栏滑杆都由
   * `statuses[id].volume` 驱动，所以数字会即时跟着动，
   * 不用等 1.5 秒轮询。
   *
   * store 是单例（pinia setup store 只跑一次），不需要取消订阅。
   */
  window.sakura.miplay.onVolumeChanged((id, volume) => {
    const prev = statuses.value[id];
    if (!prev) return; // 还没开始投送，忽略
    statuses.value[id] = { ...prev, volume };
  });

  /*
   * 订阅「会话异常结束」。
   *
   * 设备意外退出时主进程会推这个事件。这里做三件事：
   *   1. 弹 toast 告诉用户为什么停了（而不是界面静默停在「正在播放」）
   *   2. 把这台从 `activeIds` 摘掉（卡片立刻回到「投放」按钮）
   *   3. 删掉它的 status 缓存
   *
   * 不调 `release()`：主进程那边会话已经没了，再发 CLOSE 是打空。
   * `activeIds` 清空后 coordinator 的 watcher 会停管线、恢复本机声音。
   */
  /**
   * 已经**断开**（意外退出）的设备 id。
   *
   * 和「播完」分开记：`activeIds` 里没有它、`statuses` 里也没有它，
   * 光看这两处只能得出「停了」，而「停了」在播放器眼里等于
   * 「这一首放完了，切下一首」——于是无限跳歌。
   *
   * 记在这里，`outputFor().lost` 读到就把信号交给播放器，
   * 让它彻底退出投放而不是继续切歌。
   */
  const lostIds = ref<Set<string>>(new Set());

  window.sakura.miplay.onSessionEnded((id, reason) => {
    console.log('[MiPlay] 收到 session-ended', id, reason, 'activeIds=', [...activeIds.value]);
    /*
     * 只在**正在投送**的设备上提示。
     *
     * 已经退出过的设备断开会推一堆无用 toast——用户早就知道它断了。
     */
    if (activeIds.value.includes(id)) {
      /*
       * 走全局 toast（`useToast` → App.vue 的 ToastHost），
       * 不在设备卡片里显示。
       *
       * 卡片里那条是 `stall-hint`，语义是「这台设备状态不对，重新扫描试试」，
       * 和「设备意外断开了」不是一回事。混在一起用户会以为要重新扫描。
       */
      toast.error(`设备意外断开：${reason}`);
    }

    /*
     * **先标记断开，再摘 `activeIds`。**
     *
     * 顺序不能反：`outputFor().lost` 要靠这个标记，而
     * `activeIds` 一变，`outputFor().alive` 立刻就是 false，
     * 播放器那边的分支会先看到「设备不在了」。
     *
     * 标记留着不删——下次重新投这台设备时由 `cast()` 清掉。
     */
    lostIds.value = new Set([...lostIds.value, id]);

    if (activeIds.value.includes(id)) {
      activeIds.value = activeIds.value.filter((item) => item !== id);
    }
    delete statuses.value[id];

    /*
     * 独立播放的设备断开了 → 把标记也清掉。
     *
     * 不清的话 `standalone` 会一直留着：协调层所有「跟播放器联动」的
     * watcher 都在它非空时提前返回，本机之后按播放 / 切歌全都不会作用到
     * 任何设备上，而设备列表其实是空的。同时轮询表也失去了目标
     * （`targets()` 读 `activeIds`），白留一个 1 秒的定时器。
     */
    if (activeIds.value.length === 0 && standalone.value) {
      standalone.value = null;
      statusPoller.stop();
    }
  });

  /**
   * 正在「投送中」的设备 id。
   *
   * 和 `activeIds` 不是一回事：`activeIds` 是**会话已经建立、正在推流**，
   * 而这个只覆盖「用户点了投放、还在连」的那段时间。
   *
   * 妙播握手要两三秒（RTSP + 反向连接 + 管线启动），冷启动还要先解析
   * 音频地址。这期间界面如果什么都不显示，用户会以为没反应反复点——
   * 每点一次就多发一轮握手，设备端更容易乱。
   */
  const pendingIds = ref(new Set<string>());

  /** 有没有设备正在投送（按钮禁用）。会话已建立或还在连，都算。 */
  const casting = computed(() => activeIds.value.length > 0 || pendingIds.value.size > 0);

  /*
   * 向跨协议登记表报备：这些设备现在归 MiPlay 独占。
   *
   * MiPlay 的设备同一时间只接受**一个**控制连接（8899）。DLNA / Cast
   * 的轮询要是同时问它，轻则投送卡顿，重则会话被踢掉。
   *
   * MiPlay 的设备 id 本身就是 host，不用转换。
   */
  watch(activeIds, (ids) => {
    setBusy('miplay', ids);
  }, { immediate: true });

  /*
   * 注册「按 host 退出」。
   *
   * 别的协议想抢这台设备时，`occupancy` 会回调这里让我们先退。
   * MiPlay 的设备 id 就是 host，直接当 id 用。
   */
  registerStopper('miplay', async (host) => {
    if (activeIds.value.includes(host)) await release(host);
  });

  const activeRenderer = computed(
    () => renderers.value.find((r) => r.id === activeId.value) ?? null,
  );

  /** registry 接口：正在投送的那首。 */
  const player = usePlayerStore();

  /**
   * 不能被扫描结果抹掉的设备：正在投送的、以及正被本机接管的。
   *
   * 见 `scan()` 里那段说明——mDNS 和端口扫描都是有损的，再扫一次可能
   * 就找不到一台正在正常推流的电视。
   */
  const pinnedIds = computed<Set<string>>(() => {
    const ids = new Set<string>(activeIds.value);
    for (const id of player.remote?.targets ?? []) ids.add(id);
    return ids;
  });

  /**
   * 独立播放的会话（null = 没有）。
   *
   * 「独立播放」= 曲目右键「投送到设备」那条路：设备只放这一首，本机播放器
   * 完全不参与。有值时整条管线不再跟播放器走 —— 源、起点、元数据都取这里的，
   * coordinator 里所有 `player.*` 的 watcher 也全部让路。
   *
   * 为什么做得成：管线本身**不是**从 `<audio>` 实时采集的，而是拿一个 URL
   * 自己 fetch + `decodeAudioData` 整首解码（见 `useMiPlayCapture` 开头）。
   * 它需要的只是一个地址，和播放器在放什么没有关系。真正绑着播放器的是
   * 协调层（静音、起始进度、切歌 / 暂停联动），那些在 standalone 模式下跳过。
   */
  const standalone = ref<{ track: UnifiedTrack; src: string } | null>(null);

  /**
   * 独立播放时的状态轮询。
   *
   * 接管模式下状态是 `player` 的远端轮询顺带读的（`outputFor().refresh()`），
   * 独立播放没有那条线，卡片上的进度就没人更新了 —— 所以自己开一张表。
   * `targets()` 在非独立播放时返回空数组，不会和 player 的轮询抢着问设备。
   */
  const statusPoller = createLanPoller({
    intervalMs: 1_000,
    maxFailures: 3,
    restartOnStart: true,
    targets: () => (standalone.value ? [...activeIds.value] : []),
    tick: async (id) => {
      const next = await window.sakura.miplay.status(id);
      if (!next) {
        statusPoller.fail(id);
        return;
      }
      statuses.value[id] = next;
      statusPoller.succeed(id);

      /*
       * **独立播放：这一首放完就退出投送，不自动切下一首。**
       *
       * 接管模式下 `finished` 是交给 `player` 的切歌信号（`outputFor().stopped`
       * 读它），播放器据此走 `next()`。独立播放时播放器根本没参与，也没有
       * 「下一首」这回事——用户点的是「把这一首投过去」，放完就该收摊，
       * 设备回到空闲，本机继续放自己的歌。
       *
       * 不主动收尾的话，会话会一直挂在主进程里：电视停在最后一帧、卡片
       * 停在「播放中」、编码管线虽然已经送完 AU 但目标列表还在，直到用户
       * 自己去点退出。
       *
       * 判据用 `finished` 而不是 `phase === 'stopped'`：自然播完时主进程
       * 只置 `finished`，`phase` 仍是 `streaming`（见 `session.ts` 的
       * `checkFinished`）；`stopped` 是 socket 层断开或 `release()` 才会有的。
       */
      if (standalone.value && next.finished === true) {
        console.log('[MiPlay] 独立播放已播完，退出投送:', id);
        void release(id);
      }
    },
    onGiveUp: (id) => {
      console.warn('[MiPlay] 独立播放的设备失去响应:', id);
      activeIds.value = activeIds.value.filter((item) => item !== id);
      delete statuses.value[id];
      if (activeIds.value.length === 0) {
        standalone.value = null;
        statusPoller.stop();
      }
    },
  });

  const castingTrack = computed(() => {
    const current = standalone.value?.track ?? player.current;
    if (!current) return null;
    return {
      title: current.title,
      artists: current.artists?.map((a) => a.name).join('、') ?? '',
      cover: current.album?.cover ?? null,
      // 设备不报总时长时，卡片上的进度条靠它画。
      durationMs: current.durationMs,
    };
  });

  /* ---------- 扫描 ---------- */

  /**
   * 把一台设备并进列表（增量发现）。
   *
   * 同一台设备可能被推多次：mDNS 先报 IP 名、TXT 晚到再报真名，
   * 端口扫描也会报一次。按 id 合并，**新数据优先但不要丢掉已有的
   * `miName`**——那个来自 8899 查询，比 mDNS 名字更贴近用户认知。
   */
  function mergeRenderer(device: MiPlayRenderer): void {
    const idx = renderers.value.findIndex((x) => x.id === device.id);
    if (idx < 0) {
      renderers.value.push(device);
      return;
    }
    const existing = renderers.value[idx];
    renderers.value[idx] = {
      ...existing,
      ...device,
      // 名字退回 IP 时不覆盖已有的好名字
      name: device.name && device.name !== device.id ? device.name : existing.name,
      miName: device.miName || existing.miName,
      roomName: device.roomName || existing.roomName,
      model: device.model || existing.model,
    };
  }

  /**
   * 订阅增量发现。
   *
   * **只订阅一次、永不取消**：store 是单例，订阅跟着应用生命周期走。
   *
   * 不要挂在 `dispose()` 上——那个是「离开设备页」时调的，
   * 取消了下次回来就收不到增量，只能等整轮扫描。
   *
   * 重复订阅的后果是同一台设备被合并多次（幂等，但白白触发重渲染），
   * 所以这里不做成可重入的。
   */
  if (typeof window !== 'undefined' && window.sakura?.miplay?.onDeviceFound) {
    window.sakura.miplay.onDeviceFound((device) => {
      // 关掉协议时不再收（主进程也会停，这里只是保险）
      if (!enabled.value) return;
      mergeRenderer(device);
    });
  }

  async function scan(): Promise<void> {
    /*
     * 关掉时不该发组播：主进程的闸门会直接拒绝，这里先挡一层省一次往返。
     *
     * 和 DLNA 的 `scan()` 对齐——那边本来就有这道守卫，妙播这边漏了。
     * 漏掉的后果：设置里关掉妙播后，设备页的 `ensureScanned` 仍会发一轮
     * `discover`，主进程抛「已在设置里关闭」，用户看到一条莫名其妙的
     * 扫描失败提示。
     */
    if (!enabled.value) return;
    /*
     * 重入保护。
     *
     * `ensureScanned` 在面板打开时调用，用户连点「扫描」也会再进来。
     * 没有这道守卫时两轮 `discover` 并发跑，主进程侧没有 `discovering`
     * 去重（和 DLNA 不同），等于同时发两轮 mDNS 查询 + 两轮端口扫描。
     */
    if (scanning.value) return;
    scanning.value = true;
    try {
      /*
       * `discover` 只用来拿「最终全集」和「本机地址」。
       *
       * 设备的**增量展示**靠 `onDeviceFound` 推送——扫描过程中
       * 每发现一台就进列表，用户不用等整轮跑完。这里返回的列表
       * 用于收尾对齐（补上可能漏掉的、去掉已下线的）。
       */
      const [found, addrs] = await Promise.all([
        /*
         * 2500ms，不是 5000ms。
         *
         * mDNS 窗口本来就 2.5 秒，端口扫描虽然给了 5 秒上限，但设备
         * 都在前几百毫秒内应答完——`onFound` 一发现就上报，最终列表
         * 只是收尾对齐。等 5 秒纯粹是让「扫描中」的转圈多转两秒半。
         */
        window.sakura.miplay.discover(2500),
        window.sakura.miplay.localAddresses(),
      ]);
      /*
       * **正在投送的设备不能被这次扫描抹掉。**
       *
       * mDNS 应答和 8899 端口探测都是有损的：同一台电视再扫一次可能
       * 不回包（刚息屏、丢了一个 UDP、路由器开了客户端隔离）。整批替换
       * 会把它从列表里删掉，可推流其实还在正常跑 —— 用户从曲目右键投
       * 过去，再回到设备页，看到的是一张空列表，连「退出投送」都点不到。
       *
       * 按旧数据保留：这次没回包不代表它不在了，下一轮真回来了会被
       * `found` 里的新数据覆盖。
       */
      const kept = renderers.value.filter(
        (item) => pinnedIds.value.has(item.id) && !found.some((next) => next.id === item.id),
      );
      renderers.value = kept.length > 0 ? [...found, ...kept] : found;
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
   *
   * **多设备时传的是目标列表**：管线只跑一条，AU 广播给所有目标，
   * 不是每台设备一条管线（那会编码 N 次，CPU 线性增长）。
   */
  let restartAudio: ((ids: string[], startMs: number) => void) | null = null;

  function setAudioRestarter(fn: (ids: string[], startMs: number) => void): void {
    restartAudio = fn;
  }

  /**
   * 挂起 / 恢复编码循环的回调，由 coordinator 注册。
   *
   * 接管模式下这件事由 `player.playing` 的 watcher 做（用户按的是底栏）。
   * 独立播放时底栏管不到设备，卡片上的播放 / 暂停得自己叫停管线，
   * 所以把同一个动作也开一个口子给 store 用。
   */
  let capturePauser: ((paused: boolean) => void) | null = null;

  function setCapturePauser(fn: (paused: boolean) => void): void {
    capturePauser = fn;
  }

  /*
   * 合并同一轮的「重启管线」请求。
   *
   * 多设备投放时 `fanout.playTrack` 会**并发**调每台设备的 `playTrack`。
   * 如果每台都直接重启管线，第二次 start() 会把第一次的 token 废掉，
   * 结果一个 AU 都推不上去——表现就是「投两台，一台都没声音」。
   *
   * 这里把同一轮的请求收成一个：记下最后一次的起点，下一个微任务里
   * 统一用当前的 `activeIds` 重启一次。
   */
  let pendingRestart: { startMs: number } | null = null;
  let restartScheduled = false;

  function scheduleRestart(startMs: number): void {
    pendingRestart = { startMs };
    if (restartScheduled) return;
    restartScheduled = true;
    void Promise.resolve().then(() => {
      restartScheduled = false;
      const job = pendingRestart;
      pendingRestart = null;
      if (!job) return;
      const ids = [...activeIds.value];
      if (ids.length === 0) return;
      restartAudio?.(ids, job.startMs);
    });
  }

  /* ---------- 多设备同步锚点 ---------- */

  /**
   * 取一个**统一时间锚点**，供所有设备在同一时刻起播。
   *
   * 为什么必须由主进程生成：`nowUs` 底层是 `performance.now()`，
   * 那是**进程内**单调时钟。渲染进程的 `performance.now()` 和主进程
   * 的数值完全不可比（起点不同）。锚点要传给主进程里的各个 session
   * 用，就只能用主进程的基准。
   *
   * `leadMs` 是提前量：锚点不能是「现在」，得给各设备留出收到指令、
   * 开始推流的时间。太小的话慢的设备收到时锚点已过期，电视会把
   * latency 钳到 0 从当前点开始播，反而更乱。
   */
  async function makeSyncAnchor(leadMs = 500): Promise<number | undefined> {
    try {
      return await window.sakura.miplay.syncAnchor(leadMs);
    } catch (e) {
      console.warn('[MiPlay] 取同步锚点失败，退回各自计时:', e);
      return undefined;
    }
  }

  /**
   * 「同一轮」内共享的锚点。
   *
   * 多设备的 `playTrack` 是 fanout **并发**调进来的（`Promise.all`），
   * 每台各调一次 `seekToStart`。如果每台自己取锚点，就又退回
   * 「各取各的当前时刻」，同步白做。
   *
   * 关键点：**共享的是一个 Promise，不是值。**
   *
   * 并发调用会在同一微任务批次里一起进来，那时 `sharedAnchor` 还是空的。
   * 如果缓存的是值，第一个 `await` 还没返回，第二个调用看到空值又去
   * 生成一次——两边拿到不同锚点，同步照样失败。
   *
   * 缓存 Promise 就对了：第一个调用建 Promise，其余立刻复用同一个，
   * 最终 `await` 出来的是同一个数值。
   *
   * `WINDOW_MS` 取 2000ms：比任何一次用户操作间隔都短，
   * 又足够覆盖一次投送/切歌里所有设备的调用。
   */
  const ANCHOR_WINDOW_MS = 2_000;
  let sharedAnchor: { promise: Promise<number | undefined>; at: number } | null = null;

  function sharedSyncAnchor(): Promise<number | undefined> {
    const now = Date.now();
    if (sharedAnchor && now - sharedAnchor.at < ANCHOR_WINDOW_MS) {
      return sharedAnchor.promise;
    }
    const promise = makeSyncAnchor();
    sharedAnchor = { promise, at: now };
    return promise;
  }

  /** 一轮结束：下一轮重新取锚点。 */
  function resetSharedAnchor(): void {
    sharedAnchor = null;
  }

  /* ---------- 投送 ---------- */

  /**
   * 建一台设备的会话（不改 `activeIds`）。
   *
   * 多设备投放时，`playTrack` 会为每台设备各调一次。`activeIds` 由
   * `castCurrent` 统一设置——逐台往数组里塞会让 `activeIds` 反复变化，
   * 触发 coordinator 的 watcher 反复启停音频管线。
   */
  async function cast(id: string, audioSrc?: string): Promise<MiPlayRuntimeStatus> {
    /*
     * 重新投这台设备时清掉「断开」标记。
     *
     * 标记是给播放器看的「别切歌，退出投放」信号。不清的话，
     * 用户重连成功之后 `lost` 仍然是 true，播放器会立刻又退出。
     */
    if (lostIds.value.has(id)) {
      const next = new Set(lostIds.value);
      next.delete(id);
      lostIds.value = next;
    }

    try {
      const status = await window.sakura.miplay.cast(id, audioSrc);
      statuses.value[id] = status;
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
   * 给「独立播放」解析一个音频地址。
   *
   * **不能借 `player.ensureAudioSource()`**：那个会把地址写进本机 `<audio>`、
   * 顺手把 `playing` 置真、还会把元素静音 —— 独立播放的全部意义就是不碰
   * 播放器，走一遍那个等于偷偷把用户的现场换掉了。
   *
   * 所以走 `player.resolveSourceFor()`：它和 `start()` 共用同一个纯函数
   * （`resolvePlaybackSource`），离线优先、一起听共享会员、直连 / 代理偏好
   * 全都一致，只是不落地到元素上。这样不会出现「本机能放、投送说没有音源」。
   */
  async function resolveSrcFor(track: UnifiedTrack): Promise<string | undefined> {
    try {
      return (await player.resolveSourceFor(track)).url;
    } catch (cause) {
      console.warn('[MiPlay] 解析独立播放地址失败:', cause);
      return undefined;
    }
  }

  /**
   * 独立播一首：设备只放这一首，**不接管本机播放器**。
   *
   * 和设备页「投放」（`castCurrent` → `attachRemote`）的区别：
   *
   * - 接管：设备是播放器的输出端，底栏切到这首，切歌 / 暂停 / 进度都由
   *   底栏说了算，卡片只显示不控制；
   * - 独立：管线拿一个地址自己推，播放器继续放它自己的歌。卡片上出现
   *   自己的进度条，播放 / 暂停 / 拖动只影响这台设备。
   *
   * **同一时间只服务一台设备**：`activeIds` 是「一组一起播」的语义，
   * 卡片上的传输控制是整组下发的，两台各放各的歌会互相打架。
   */
  async function castStandalone(id: string, track: UnifiedTrack): Promise<boolean> {
    // 这台可能正被 DLNA 占着（小米电视三个协议都支持），先问一句再抢。
    if (!(await confirmTakeovers('miplay', [id]))) return false;

    // 收掉现有会话：接管中的先退出接管，别的独立播放设备也停掉。
    if (player.remote?.targets.some((item) => activeIds.value.includes(item))) {
      await player.detachRemote(false);
    }
    for (const other of activeIds.value.filter((item) => item !== id)) {
      await release(other);
    }
    if (activeIds.value.includes(id)) await release(id);

    const src = await resolveSrcFor(track);
    if (!src) {
      toast.error('这首歌没有可用的音频来源');
      return false;
    }

    /*
     * **先立标记，再改 `activeIds`。**
     *
     * coordinator 监听 `activeIds` 的跃迁来起管线，它靠 `standalone`
     * 决定用哪个源、要不要静音本机。反过来写的话，那一轮会用播放器
     * 当前那首歌的地址起管线 —— 电视放出来的是用户本机在听的歌。
     */
    standalone.value = { track, src };
    try {
      await cast(id, src);
      // 从 0 开始：独立播放没有「接着本机进度」这回事。
      await window.sakura.miplay.seekToStart(id, 0);
    } catch {
      standalone.value = null;
      return false;
    }

    activeIds.value = [id];
    statusPoller.start();
    return true;
  }

  /**
   * 投放中途追加一台设备。
   *
   * 和 `castCurrent` 的区别：**不重启音频管线**。
   *
   * 新设备要做两件事：
   *   1. 建会话（`cast`）——握手、RTSP、PLAY；
   *   2. 把时钟锚到当前播放位置（`seekToStart`），否则它从 0 开始，
   *      和已经在放的那台差一大截。
   *
   * 然后 `activeIds` 追加它，coordinator 的 watcher 看到集合变化后
   * 会调 `capture.setTargets()` 把新设备纳入广播——编码游标不动，
   * 老设备不会被打断。
   */
  /**
   * 正在「追加设备」的标记。
   *
   * `addTarget` 会 `cast()` 建会话再 `attachRemote`，而 `attachRemote`
   * 内部会调 `playTrack`。`playTrack` 看到会话已在，会走「切歌重锚」
   * 分支 → `scheduleRestart` → **重启共享管线**。
   *
   * 后果：已经在放的那台从头开始，用户听到「加第二台，第一台跳回开头」。
   *
   * 用这个标记让 `playTrack` 知道这次是追加，不是切歌：
   * 只锚时钟，不动管线。
   */
  let addingTarget = false;

  async function addTarget(id: string): Promise<boolean> {
    if (activeIds.value.includes(id)) return true;

    /*
     * **独立播放中不能「追加」。**
     *
     * 追加的语义是「加入这条正在推的流」，而独立播放推的是**另一首歌**
     * （不是本机当前这首）—— 加进去的话，新设备会收到单次投送那首，
     * 同时 `attachRemote` 会把 `standalone` 清掉、把整组切回本机这首，
     * 原来那台单次的设备就被一起拽进跟随组了。
     *
     * 用户看到的正是：「A 在单独投一首，我去点 B 的投放，结果 A 也变成
     * 跟着桌面端放了」。
     *
     * 走 `castCurrent` 才对：它会把单次会话收掉，再按跟随组重建。
     */
    if (standalone.value) {
      await castCurrent([id]);
      return activeIds.value.includes(id);
    }

    // 冷启动时地址还没解析，先补一次（见 `castCurrent` 里的说明）。
    const src = currentAudioSrc() ?? (await player.ensureAudioSource());
    if (!src) {
      toast.error('当前没有可用的音频地址');
      return false;
    }

    /*
     * 追加设备也要问一句。
     *
     * 场景：MiPlay 正在投电视 A，用户想再加电视 B，而 B 正被 DLNA 占着。
     * 这时候 B 需要先让 DLNA 退出，否则妙播在 B 上握手会和 DLNA 的
     * SOAP 会话打架。
     */
    if (!(await confirmTakeovers('miplay', [id]))) return false;

    addingTarget = true;
    /*
     * 追加设备也要置「投送中」：卡片点的是同一颗按钮，用户看不出
     * 这次走的是 `addTarget` 还是 `castCurrent`。握手同样是两三秒，
     * 没反馈就会被反复点。
     */
    pendingIds.value.add(id);
    try {
      try {
        await cast(id);
      } catch {
        return false;
      }

      /*
       * 追加设备 = 整组一起播（见 `player.attachRemote` 的说明）。
       *
       * 这里不再尝试「保持暂停」：`cast(id)` 的 RTSP `PLAY` 已经让
       * 电视进入渲染态，事后补 PAUSE 只能按回去，中间会有声音漏出来。
       * 与其做半吊子的继承，不如统一成「点了投放就一起响」。
       */

      /*
       * 把这一台交给 `player.attachRemote` 去并进当前组。
       *
       * **不要自己拼 fanout 再 attach。**
       *
       * `attachRemote` 内部已经处理了「已有 remote」的情况：
       *   - 当前是单台输出 → 升级成 GroupOutput（`addRemoteTarget`）
       *   - 当前已经是组   → 直接 `add`
       * 而且它会用 `preciseTime()` 把新设备锚到当前进度。
       *
       * 自己 `createFanoutOutput(所有设备)` 再 attach，等于把老设备
       * **重新包一遍**——`addRemoteTarget` 看到 `remote` 已存在，
       * 又会把新包的整体当「一台设备」加进去，组里出现嵌套 fanout，
       * 控制指令被重复下发，音量翻倍、seek 发两次。
       */
      const output = outputFor(id);
      const attached = await player.attachRemote(output);
      if (!attached) {
        // 没起来就把会话收掉，别留一个不出声的
        try {
          await window.sakura.miplay.release(id);
        } catch { /* 忽略 */ }
        delete statuses.value[id];
        toast.error('这台设备投放失败');
        return false;
      }

      /*
       * 顺序：先 attach 再设 `activeIds`。
       *
       * `activeIds` 一变，coordinator 的 watcher 就调 `capture.setTargets()`
       * 把新设备纳入广播。太早设的话，新设备的会话还在握手，
       * `pushFrame` 会打空。
       */
      activeIds.value = [...activeIds.value, id];

      /*
       * **整组重锚。**
       *
       * 新设备是「从当前进度开始播」，但老设备从它们的旧锚点一路播到了
       * 现在——两边的 `TIME_OFFSET` 不同，播放位置就不同，听起来就是
       * 「新加的那台慢半拍/快半拍」。
       *
       * 只给新设备锚定没用：老设备不会自动跟过来。必须让**整组**
       * 统一到同一个锚点、同一个位置，这才是真正对齐。
       *
       * 这等价于用户手动拖一下进度条（那正是他验证过能同步的操作），
       * 只是这里自动做了。
       *
       * 位置取 `player.preciseTime()`：它比 `currentTime` 精确
       * （后者只靠 `timeupdate` 刷新，约 4Hz，差零点几秒）。
       */
      const groupIds = [...activeIds.value];
      if (groupIds.length > 1) {
        const positionMs = Math.max(0, Math.round(player.preciseTime() * 1000));
        const anchorUs = await makeSyncAnchor();
        for (const gid of groupIds) {
          try {
            await window.sakura.miplay.seekToStart(gid, positionMs, anchorUs);
          } catch (e) {
            console.warn(`[MiPlay] 整组重锚失败 (${gid}):`, e);
          }
        }
        /*
         * **显式唤醒每一台。**
         *
         * 追加设备 = 整组一起播（见 `player.attachRemote`）。
         * 光靠 `seekToStart` 不够：它清的是主进程会话的 `paused`，
         * 而电视侧的渲染器可能仍停在暂停上——特别是用户手动
         * 暂停过的那台，它收到的是 `PAUSE` 指令。
         *
         * 所以要逐台补一条 `RESUME`。对已经在播的幂等。
         */
        for (const gid of groupIds) {
          try {
            await window.sakura.miplay.play(gid);
          } catch (e) {
            console.warn(`[MiPlay] 唤醒失败 (${gid}):`, e);
          }
        }
        /*
         * 管线也要跟着重来一遍，否则它还在按旧游标推 AU，
         * 而各设备已经按新锚点排程——第一批 AU 的 PTS 会对不上。
         *
         * 无条件重启：追加设备 = 整组一起播（见 `player.attachRemote`）。
         */
        restartAudio?.(groupIds, positionMs);
        console.log(
          `[MiPlay] 整组重锚到 ${positionMs} ms（${groupIds.length} 台，` +
          `锚点 ${anchorUs ?? '各自计时'}）`,
        );
      }
    } finally {
      addingTarget = false;
      pendingIds.value.delete(id);
    }

    const name = renderers.value.find((r) => r.id === id)?.name ?? id;
    toast.success(`已追加 ${name}`);
    return true;
  }

  /**
   * 把当前这首投到一台或多台设备上。
   *
   * 走 `attachRemote` 而不是直接 `cast()`：设备要**接管**本机播放器，
   * 否则 `player.seek()` 不会下发定位，拖动进度条对设备无效。
   *
   * 多设备时用 `createFanoutOutput` 把多个 `outputFor` 合成一个：
   * `player` 仍然只看到「一台设备」，控制条、进度、音量都自动广播。
   *
   * @param idOrIds 单台设备 id，或多台设备 id 数组（第一台是主设备）
   */
  /**
   * 多设备投送前的接管检查。
   *
   * 逐台问，不合并成一个弹窗：
   *
   *   - 用户可能只同意其中一台（「电视可以抢，音箱别动」）
   *   - 合并成「有 2 台被占用，是否全部切换」的话，用户没法只切一台
   *
   * 任何一台被拒绝就整体中止。理由：多设备投放是「一起听」的语义，
   * 少一台就变成了「投到剩下那几台」，和用户点的按钮预期不符。
   * 想只投一台的话，单独点那一台的投放就行。
   */
  async function confirmTakeovers(protocol: string, ids: string[]): Promise<boolean> {
    for (const id of ids) {
      const device = renderers.value.find((r) => r.id === id);
      const host = deviceHost(device ?? {});
      const name = device?.miName || device?.name || id;
      const ok = await confirmTakeover(protocol, host, name);
      if (!ok) {
        console.log('[MiPlay] 用户取消接管:', name);
        return false;
      }
      /*
       * 用户同意了 → 让占用的协议退出。
       *
       * 必须在 `confirmTakeover` 之后、投送之前做：老会话不先退，
       * 新会话握手时设备还在给老连接发数据，8899 会拒绝或串流。
       */
      const owner = busyOwner(host);
      if (owner && owner !== protocol) {
        console.log(`[MiPlay] 让 ${owner} 退出 ${name}`);
        await stopOwner(host!, owner);
      }
    }
    return true;
  }

  async function castCurrent(idOrIds: string | string[]): Promise<void> {
    const ids = (Array.isArray(idOrIds) ? idOrIds : [idOrIds]).filter(Boolean);
    if (ids.length === 0) return;

    /*
     * **入口就置「投送中」。**
     *
     * 从点击到设备真的连上要好几步：冷启动先解析音频地址、可能弹
     * 「接管确认」、然后每台握手要两三秒。这期间界面没反馈的话，
     * 用户会以为没反应反复点，每点一次就多发一轮握手。
     *
     * `finally` 里统一清：任何一步失败（没地址、用户取消、设备拒绝）
     * 都要把按钮恢复，否则会永远停在「投送中」。
     */
    for (const id of ids) pendingIds.value.add(id);
    try {
      /*
       * **先确保音频地址解析出来了。**
       *
       * 冷启动（应用刚起来、没播放过任何东西）时 `<audio>.src` 是空的，
       * `currentAudioSrc()` 直接读它就会拿到 undefined，于是报
       * 「当前没有可用的音频地址」——而地址其实只是还没解析。
       *
       * `ensureAudioSource()` 会走一遍 `start()` 的解析流程（离线直读、
       * 共享地址回退、音质选择都在里面），但不会让本机出声。
       * 解析过就直接返回，不产生额外往返。
       */
      const src = currentAudioSrc() ?? (await player.ensureAudioSource());
      if (!src) {
        toast.error('当前没有可用的音频地址');
        return;
      }

      /*
       * 先问一句：这些设备里有没有正被别的协议占着的？
       *
       * 一台小米电视同时支持 MiPlay / DLNA / Cast。用户在 DLNA 上放着歌，
       * 又想用妙播推——直接抢会让 DLNA 的会话莫名其妙断掉
       * （设备的 8899 只接受一个控制连接），所以先问清楚。
       *
       * 用户同意就把占用的那边停掉，再继续投。
       */
      const ready = await confirmTakeovers('miplay', ids);
      if (!ready) return;

      /*
       * **收掉不在这次投放里的旧会话。**
       *
       * 典型场景：A 正在「单次投送」一首歌，用户在设备页点 B 的「投放」
       * （= 跟随本机）。妙播只有**一条编码管线**，一次只能编码一个音源，
       * 单次那首和「跟着本机放」在物理上没法同时推给两台设备。
       *
       * 不收的话更糟：下面 `activeIds.value = ids` 会把 A 覆盖掉，
       * 卡片显示「空闲」，可主进程里 A 的会话还挂着继续收流——
       * 界面和实际完全对不上。
       *
       * DLNA 不需要这一步（设备自己拉流，两种模式可以并存）。
       */
      const stale = activeIds.value.filter(
        (item) => !ids.includes(item) && !(player.remote?.targets.includes(item) ?? false),
      );
      if (stale.length > 0) {
        if (standalone.value) {
          toast.info('妙播同一时间只能推一路，已停止其它设备的单次投送');
        }
        for (const item of stale) await release(item);
      }

      /*
       * **走到这里就一定是「跟随」模式，独立播放的标记必须清掉。**
       *
       * 通常上面那一步已经清了（单次那台不在这次投放里，会被 `release`
       * 收到 `activeIds` 为空）。但有一种漏网：用户对**同一台**设备点投放，
       * `ids` 里就包含它，`stale` 是空的，标记留了下来。
       *
       * 留着的话协调层所有 `player.*` 的 watcher 继续提前返回 ——
       * 底栏的播放 / 暂停 / 切歌对这台设备完全不起作用，
       * 而卡片上写的是「跟随播放」。
       */
      if (standalone.value) {
        standalone.value = null;
        statusPoller.stop();
      }

      console.log('[MiPlay] casting to', ids.join(', '), 'audioSrc =', src);

    const outputs = ids.map((id) => outputFor(id));
    const output = outputs.length === 1
      ? outputs[0]!
      : createFanoutOutput(outputs, {
          // 一台掉线不影响其余继续放
          onChildLost: (id) => {
            console.warn('[MiPlay] 设备掉线:', id);
            activeIds.value = activeIds.value.filter((item) => item !== id);
          },
        });

    /*
     * **先 attach，再设 `activeIds`。顺序不能反。**
     *
     * `attachRemote` 内部会逐台 `playTrack` → `cast()`，每台握手要两三秒。
     * 而 `activeIds` 一变，coordinator 的 watcher 立刻起音频管线。
     *
     * 之前我先设了 `activeIds` 再 attach，结果：
     *   管线在会话还不存在时就开始编码 → `pushFrame` 找不到会话 → 静默丢弃；
     *   同时 `waitForDrain` 读到的 `queueDepth` 恒为 0（没有会话），
     *   背压形同虚设 → 三秒内把整首歌推完，全部丢进虚空。
     * 用户听到的是「从中间某处开始播」，或者干脆没声音。
     *
     * 等 attach 回来（会话都已建立）再设 `activeIds`，管线才会在
     * 有会话可写的时候启动。
     */
    const attached = await player.attachRemote(output);
    if (!attached) {
      console.warn('[MiPlay] 接管播放器失败，进度条将只控制本机');
      /*
       * **把刚建立的会话收掉。**
       *
       * `attachRemote` 内部已经逐台 `playTrack` → `cast()` 建好了会话
       * （设备那边真的开始收流了）。这里直接 return 的话：
       *
       *   - 会话留在主进程里，设备继续播放；
       *   - `activeIds` 却没设，卡片显示「未投放」；
       *   - 用户再点一次投放，`cast()` 会覆盖旧会话（`existing.stop()`），
       *     又是一轮握手。
       *
       * 收掉比留着干净：用户看到的「投放失败」和设备的实际状态一致。
       */
      await Promise.all(
        ids.map(async (item) => {
          try {
            await window.sakura.miplay.release(item);
          } catch { /* 会话可能本来就没建起来 */ }
          delete statuses.value[item];
        }),
      );
      return;
    }

    activeIds.value = ids;

    /*
     * **首次投送多台：整组统一重锚。**
     *
     * 每台设备的 `cast()` 是串行跑的（`attachRemote` 内部逐台），
     * 各自的 `TIME_OFFSET` 在**自己握手完成那一刻**生成
     * （`session.ts` 的 `streamStartedAtUs = nowUs()`）。
     *
     * 第一台和第二台握手差两三秒，它们的 `TIME_OFFSET` 就差两三秒，
     * 播放位置也差两三秒——这就是用户听到的「刚投送时差得最多」。
     *
     * 修法：全部建好会话之后，用**同一个锚点 + 同一个位置**让整组
     * 重新锚定一次。等价于用户手动拖一下进度条（他验证过那样能同步），
     * 只是这里自动做。
     *
     * 单台不需要：一台设备没有「和谁对齐」的问题。
     */
    if (ids.length > 1) {
      const positionMs = Math.max(0, Math.round(player.preciseTime() * 1000));
      const anchorUs = await makeSyncAnchor();
      await Promise.all(
        ids.map(async (id) => {
          try {
            await window.sakura.miplay.seekToStart(id, positionMs, anchorUs);
          } catch (e) {
            console.warn(`[MiPlay] 整组重锚失败 (${id}):`, e);
          }
        }),
      );
      // 无条件重启：投送 = 播放（见 `player.attachRemote` 的说明）。
      restartAudio?.(ids, positionMs);
      console.log(
        `[MiPlay] 首次投送整组重锚到 ${positionMs} ms（${ids.length} 台，` +
        `锚点 ${anchorUs ?? '各自计时'}）`,
      );
    }

    const names = ids
      .map((id) => renderers.value.find((r) => r.id === id)?.name ?? id)
      .join('、');
    toast.success(`正在投送到 ${names}`);
    } finally {
      /*
       * 无论成败都清「投送中」。
       *
       * 不清的话，没地址、用户取消接管、握手失败这些路径会把按钮
       * 永远停在「投送中」并禁用——比原来「没反应」更糟。
       *
       * 成功后 `activeIds` 已经设了，卡片走「投放中」那套渲染，
       * 不再看 `pendingIds`，所以这里清掉不会闪。
       */
      for (const id of ids) pendingIds.value.delete(id);
    }
  }

  /**
   * 退出投放。
   *
   * @param id 只退出这一台（多设备时用）；不传则退出全部
   */
  async function release(id?: string): Promise<void> {
    const target = id ?? null;
    /*
     * 指定了 id 但它不在投放列表里 → 什么都不做。
     *
     * 不守这一下的话，`release('x')` 会让 `remaining` 等于原来的
     * `activeIds`（等于没退），却仍然往主进程发一次 `release('x')`。
     * 单次无害，但 stopper 之类的外部调用方传错 id 时行为会很怪。
     */
    if (target !== null && !activeIds.value.includes(target)) return;

    const removing = target ? [target] : [...activeIds.value];
    if (removing.length === 0) return;

    const remaining = activeIds.value.filter((item) => !removing.includes(item));

    /*
     * **先清 `activeIds`，再做协议层收尾。**
     *
     * 这是「点一次退不干净、要点两下」的根因。
     *
     * 之前是 `await player.detachRemote()` → `await miplay.release()` →
     * 最后才 `activeIds.value = remaining`。而 `detachRemote` 内部
     * `void output.release()` 是 fire-and-forget，它会立刻走到
     * `outputFor.release()` 把 `statuses[id]` 删掉。
     *
     * 于是中间出现一个状态：`statuses` 里没数据了（卡片显示空），
     * 但 `activeIds` 还包含这台（卡片仍算「投放中」）。
     * `deviceCard` 的 `isActive` 读的是 `activeIds`，
     * 所以卡片停在「投送中」的半死状态——用户看到的就是「没退干净」，
     * 再点一下才把 `activeIds` 清掉。
     *
     * 现在反过来：状态先清（UI 立刻正确），协议收尾放后面慢慢做。
     * 收尾失败不影响 UI——设备已经不在投放列表里了。
     */
    activeIds.value = remaining;

    /*
     * 整组退干净了 → 下一轮重新取锚点。
     *
     * 不清的话，用户在 2 秒内「全退再全投」会复用上一轮的锚点，
     * 那个时刻可能已经过期（设备收到时锚点在过去），电视会把
     * latency 钳到 0 从当前点开始播，反而错位。
     */
    if (remaining.length === 0) resetSharedAnchor();

    /*
     * 独立播放退干净了就清标记 + 停自己的状态轮询。
     *
     * 放在改完 `activeIds` 之后：coordinator 的 watcher 是异步的，
     * 这一整段同步代码跑完它才执行，那时 `standalone` 已经是 null，
     * 它据此知道「这次收尾不用恢复本机静音」（本来就没静音过）。
     */
    if (remaining.length === 0 && standalone.value) {
      standalone.value = null;
      statusPoller.stop();
    }

    /*
     * 交给 `player` 收尾的条件：**要退的那些设备里，有被 player 接管的**。
     *
     * 不能只判 `player.remote` 存不存在。`release('A')` 在 remote 只含 B
     * 时也会进这个分支，然后 `removeRemoteTarget('A')` 因为
     * `!output.targets.includes('A')` 直接返回——A 的会话永远收不掉。
     */
    const owned = player.remote?.targets.some((item) => removing.includes(item)) ?? false;

    if (owned && remaining.length > 0) {
      /*
       * 只退一台、还有设备剩下：交给 `removeRemoteTarget` 从组里摘。
       *
       * 它内部会 `child.release()`（收掉这台的会话）+ `output.remove(id)`，
       * 组里只剩一台时才会 `detachRemote`——那种情况在
       * `remaining.length > 0` 下不会发生（组里必然不止一台）。
       */
      for (const item of removing) {
        await player.removeRemoteTarget(item).catch(() => { /* 已摘 */ });
      }
      return;
    }

    /*
     * 全退，或者要退的设备没被 player 接管：
     * 摘掉接管（退回本机），再逐个收会话。
     *
     * `detachRemote` 内部会 `await output.release()`，那已经覆盖了
     * 「停掉每一台」。但它只处理**组里的**设备，没被接管的那些
     * 还得自己收——所以下面统一再走一遍。
     *
     * 主进程的 `release` 是幂等的（会话不在就直接返回），重复调用无害。
     */
    if (owned && player.remote) {
      await player.detachRemote(false).catch(() => { /* 已摘 */ });
    }

    await Promise.all(
      removing.map(async (item) => {
        try {
          await window.sakura.miplay.release(item);
        } catch { /* 忽略 */ }
        delete statuses.value[item];
      }),
    );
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
      /**
       * 开始播放某首曲目（切歌也走这里）。
       *
       * 三件事：
       *   1. 会话不在就建（`cast`）；
       *   2. 会话已在就**重锚时钟**——新歌要从 0 开始，不能接着上一首的进度；
       *   3. 通知 coordinator 重新编码新曲目。
       *
       * 第 2、3 步是「手动下一首还是同一首歌」的修复：
       * 之前这里只 `cast`，会话已存在时什么都不做，于是电视继续播旧的那首，
       * 而界面已经跳到下一首了。
       */
      async playTrack(track: UnifiedTrack, startSeconds: number): Promise<boolean> {
        void track;
        /*
         * 播放器开始驱动这台设备了 → 不再是「独立播放」。
         *
         * 这里是接管路径的唯一入口（`attachRemote` → `outputFor().playTrack`）。
         * 不清标记的话，协调层会继续跳过所有播放器联动（静音、切歌、暂停），
         * 而 `player.remote` 又已经挂上了 —— 两边各按各的理解跑，
         * 表现是「接管了但底栏按暂停，电视不停」。
         */
        if (standalone.value) {
          standalone.value = null;
          statusPoller.stop();
        }
        try {
          /*
           * 会话不在就建。
           *
           * 会话已在（切歌）时**不要在这里重锚时钟**：
           * coordinator 的 `player.current.key` watcher 会做这件事，
           * 顺序是 seekToStart(0) → pushMediaInfo → stop → start。
           *
           * 这里再调一次 seekToStart 会和 watcher 打架，
           * 而 restartAudio 会 stop() 掉刚起来的管线，导致没声音。
           */
          const at = Math.max(0, Math.round(startSeconds * 1000));

          /*
           * 「这台设备有会话吗」的判断。
           *
           * 多设备时不能再用 `activeId.value !== deviceId`——那只看主设备。
           * 用 `statuses` 里有没有这台的状态来判断会话在不在：`cast()` 成功
           * 后立刻写入，`release()` 时删掉。
           */
          const hasSession = statuses.value[deviceId] !== undefined;

          if (!hasSession) {
            /*
             * 首次投送：建会话。
             *
             * 音频管线由 coordinator 的 `activeIds` watcher 启动——
             * 这里不能再启动一次，否则两条循环同时往一个会话推 AU。
             */
            await cast(deviceId);
          } else if (addingTarget) {
            /*
             * **追加设备**，不是切歌。
             *
             * `addTarget` 已经 `cast()` 建好会话，`attachRemote` 走到这里。
             * 这时共享管线正在给老设备推流——**绝对不能重启**，
             * 否则老设备从头开始，用户听到「加第二台，第一台跳回开头」。
             *
             * 只做一件事：把这台的时钟锚到当前进度，和正在放的对齐。
             * 管线靠 coordinator 的 `setTargets()` 把它纳入广播，
             * 编码游标不动。
             */
            /*
             * 先把这台锚到当前进度。
             *
             * **这只是过渡**：老设备还停在它们各自的旧锚点上，所以
             * `addTarget` 会在 attach 完成后做一次**整组重锚**，
             * 把所有设备（含这一台）统一到同一个锚点。
             *
             * 这里仍要调一次，是因为 `setTargets()` 之后管线会立刻
             * 开始给新设备推 AU，不先锚定的话它收到的第一批 AU
             * 会按错误的基准排程，听起来是「从别处开始」。
             */
            await window.sakura.miplay.seekToStart(deviceId, at, await sharedSyncAnchor());
          } else {
            /*
             * 切歌（手动下一首 / 自动切歌）：会话已经在。
             *
             * 这里必须**自己**重启管线，不能指望 coordinator 的
             * `player.current.key` watcher——那个 watcher 在 `next()` 改
             * index 的瞬间就触发了，那时 `start()` 还在解析新歌地址，
             * `element.src` 仍是上一首，重新编码出来的是旧歌。
             *
             * 而 `playTrack` 是在解析完成、`element.src` 已换好之后才被调用的，
             * 此时取 src 才是新歌。
             *
             * **先恢复播放态。**
             *
             * `start()` 在调这里之前先设了 `playing.value = false`，
             * 那会触发 coordinator 的 `player.playing` watcher →
             * `capture.suspend()`。而新管线的编码循环开头就是
             * `while (suspended) await sleep(50)`，于是推不出任何 AU，
             * 新歌一点声音都没有。
             */
            await window.sakura.miplay.seekToStart(deviceId, at, await sharedSyncAnchor());
            /*
             * 先让 player 回到「在播」状态。
             *
             * `start()` 在调这里之前设了 `playing.value = false`，
             * coordinator 的 `player.playing` watcher 会因此
             * `capture.suspend()`；而它的 `await pause()` 是 IPC，
             * 所以 `suspend()` 一定晚于 `restartAudio()` 启动的 `start()`。
             * 新管线的编码循环开头 `while (suspended)` 就卡住了，没声音。
             *
             * 这里把 `playing` 翻回 true，watcher 随即 `capture.resume()`。
             * 顺序必须在 `restartAudio` 之前——它是同步调用，
             * 会立刻开始 `capture.start()`。
             */
            /*
             * 恢复播放态并重启管线。
             *
             * `start()` 在调这里之前设了 `playing.value = false`，
             * coordinator 的 `player.playing` watcher 会因此
             * `capture.suspend()`。而新管线的编码循环开头是
             * `while (suspended) await sleep(50)`，于是推不出任何 AU，
             * 新歌一点声音都没有。
             *
             * 无条件置 true：追加设备 = 整组一起播（见
             * `player.attachRemote`）。顺序必须在 `restartAudio` 之前
             * ——它是同步调用，会立刻开始 `capture.start()`。
             */
            player.playing = true;
            player.intendsToPlay = true;
            await window.sakura.miplay.play(deviceId);
            /*
             * 用 `scheduleRestart` 而不是直接调。
             *
             * 多设备时 fanout 会并发调每台的 `playTrack`，直接调会互相
             * 取消管线（见 `scheduleRestart` 的注释）。
             */
            scheduleRestart(at);
          }
          return true;
        } catch (e) {
          console.error('[MiPlay] playTrack 失败:', e);
          return false;
        }
      },

      /*
       * **单台设备的 pause / resume / seek。**
       *
       * 不能调外层的 `pausePlayback()` / `seek()`——那两个是**全组广播**，
       * 而 `fanout` 会逐台调 `child.pause()`，于是 N 台设备变成 N² 次
       * 下发：点一次暂停，每台收到 N 条 PAUSE。
       *
       * 单设备时两者等价（N=1），多设备时差一个数量级。
       * 全组广播由 `miplay.pausePlayback()` / `miplay.seek()` 负责，
       * 那是 `toggle()` 和 UI 滑杆走的路径。
       */
      async pause(): Promise<void> {
        try {
          await window.sakura.miplay.pause(deviceId);
        } catch { /* 单台失败不影响其余 */ }
      },

      async resume(): Promise<void> {
        try {
          await window.sakura.miplay.play(deviceId);
        } catch { /* 单台失败不影响其余 */ }
      },

      /** 拖动进度条会走到这里。 */
      async seek(seconds: number): Promise<void> {
        const targetMs = Math.max(0, Math.round(seconds * 1000));
        try {
          await window.sakura.miplay.seekToStart(deviceId, targetMs);
        } catch (e) {
          console.warn(`[MiPlay] seek 重锚时钟失败 (${deviceId}):`, e);
        }
        /*
         * 重启管线用 `scheduleRestart`，不是直接调。
         *
         * fanout 会并发调每台的 `seek`，直接重启会互相取消管线
         * （见 `scheduleRestart` 的注释）。它内部会合并成一次，
         * 并对 `activeIds` 里的**所有**设备生效——这正是多设备 seek
         * 需要的：所有设备用同一个 `targetMs`。
         */
        scheduleRestart(targetMs);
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
          if (!next) {
            /*
             * 会话没了（主进程已摘掉）。
             *
             * 这里要**自己**同步 `activeIds`，不能指望 fanout 的
             * `onChildLost`：`player.addRemoteTarget` 内部升级成组时
             * 没有传这个回调（它不知道我们的 store），
             * 所以那条路径上掉线是静默的。
             *
             * 不同步的话，`activeIds` 里留着一台已经没会话的设备：
             * coordinator 仍把它当目标推 AU（打空），
             * 卡片也一直显示「投放中」。
             *
             * **还要标记 `lost`。** 这条路径比 `onSessionEnded` 更常见：
             * 主进程的断开事件可能因为各种原因没到（事件比轮询晚、
             * 或者会话是被 `release` 之外的方式摘掉的），轮询才是
             * 最终兜底。不标记的话播放器会把它当成「这首放完了」
             * 一直切歌。
             */
            if (activeIds.value.includes(deviceId)) {
              lostIds.value = new Set([...lostIds.value, deviceId]);
              activeIds.value = activeIds.value.filter((item) => item !== deviceId);
            }
            delete statuses.value[deviceId];
            return false;
          }
          statuses.value[deviceId] = next;
          return true;
        } catch {
          return false;
        }
      },

      /**
       * 这台设备是否还在投放组里。
       *
       * `fanout` 用它把已退出的设备排除出 `alive()`：被摘掉的设备
       * `statuses` 可能还留着最后一帧 `streaming`，不排除的话
       * `stopped` 判定会永远等它——表现是「一首放完就卡住」。
       */
      get alive(): boolean {
        return activeIds.value.includes(deviceId);
      },

      /**
       * 设备断开（不是播完）。
       *
       * 播放器看到它就不再切下一首，而是彻底退出投放退回本机。
       * 没有这个信号的话，「设备断了」和「这首放完了」在
       * `stopped` 上是同一个值，播放器只能一直切歌。
       */
      get lost(): boolean {
        return lostIds.value.has(deviceId);
      },

      get stopped(): boolean {
        const state = statuses.value[deviceId];
        if (!state) return true;
        /*
         * 三种「停了」：
         *   1. 会话已经停了 / 出错；
         *   2. 这一首放完了（`finished`）——推流模式下电视不会主动回报
         *      「播完」，是主进程按「AU 送完 + 队列空 + 播到时长」算出来的。
         *
         * 第 2 条是自动切下一首的关键：少了它，`phase` 永远停在 'streaming'，
         * `stopped` 永远 false，`applyRemoteStatus` 里的切歌分支永远不进去。
         */
        return (
          state.phase === 'stopped' ||
          state.phase === 'error' ||
          state.finished === true
        );
      },

      async setVolume(level: number): Promise<void> {
        await window.sakura.miplay.setVolume(deviceId, level);
        /*
         * 立刻回读 status，把新音量写进 `statuses`。
         *
         * 不回读的话，`get volume()` 要等 1.5 秒的轮询才看到新值；
         * 而卡片滑杆的草稿只按住 1.2 秒（`deviceCard.ts` 的 `holdMs`），
         * 草稿先过期 → 回落到还停在旧值的 `adapter().volume` →
         * 滑杆弹回旧音量，等轮询追上来再弹回去。
         * 用户看到的就是「调到 56 又跳回 7」。
         */
        try {
          const next = await window.sakura.miplay.status(deviceId);
          if (next) statuses.value[deviceId] = next;
        } catch { /* 会话可能刚好断了 */ }
      },

      async setMuted(muted: boolean): Promise<void> {
        await window.sakura.miplay.setMuted(deviceId, muted);
        /*
         * 回读一次，和上面的 `setVolume` 同理。
         *
         * 取消静音会还原到静音前的音量，不回读的话滑杆停在 0、
         * 图标也还是静音态，用户以为没生效。
         */
        try {
          const next = await window.sakura.miplay.status(deviceId);
          if (next) statuses.value[deviceId] = next;
        } catch { /* 会话可能刚好断了 */ }
      },

      get volume(): number | null {
        /*
         * 设备音量（0..100）。`null` = 还没读到，界面显示「未知」而不是 0。
         *
         * 之前这里硬编码 `return null`，注释写「MiPlay 协议不回报音量」——
         * 那是加 `GET_VOLUME` 之前的状态。现在主进程：
         *   - 握手后发 `GET_VOLUME(0x000e)` 读一次
         *   - 每次 `setVolume` 立刻写回 `deviceStatus.volume`
         *   - 收到 `0x0022 NOTIFY` 的 `volume` 通知时更新（设备侧改音量）
         * 所以 `status.volume` 一直是有效的。
         */
        const state = statuses.value[deviceId];
        if (state?.volume === undefined) return null;
        return Math.round(state.volume);
      },

      get muted(): boolean {
        /*
         * 从音量推导，和卡片同一套逻辑。
         *
         * MiPlay 没有独立的静音命令（`SET_VOLUME` 只有音量值），
         * 静音就是把音量设 0，所以协议层没有 muted 字段可读。
         *
         * 之前这里硬编码 `false`，后果是 `fanout` 的「全部静音才算静音」
         * 永远为假——多设备投放时点静音，控制条图标不变。
         */
        return statuses.value[deviceId]?.volume === 0;
      },

      /**
       * 单台设备的 release。
       *
       * 三条路径都会走到这里：
       *   1. 卡片电源键 → `deviceCard.release()` → `player.removeRemoteTarget()`
       *      → `child.release()`（就是这里）
       *   2. `player.detachRemote()` → `void output.release()` → 这里
       *   3. `miplay.release()` 全退路径 → `window.sakura.miplay.release()`（不经过这里）
       *
       * **必须自己同步 `activeIds`。**
       *
       * 之前这里只 `delete statuses`，不动 `activeIds`。而卡片电源键走的是
       * 路径 1——它根本不经过 `miplay.release()`，所以 `activeIds` 永远
       * 清不掉：封面/歌名（来自 `castingTrack`）继续显示，状态词却因为
       * `statuses` 已删变成「空闲」。用户看到的就是「点一下没退干净，
       * 封面还在，要点第二下」。
       *
       * 第二下之所以有效：那时 `ownedByPlayer()` 已经是 false
       * （`detachRemote` 把 `remote` 清了），`deviceCard.release()`
       * 改走 `adapter().release()` → `miplay.release()` → 清 `activeIds`。
       *
       * 同步 `activeIds` 而不是调外层 `release()`：那条路径会反过来调
       * `player.removeRemoteTarget()` → `child.release()`，无限递归。
       */
      async release(): Promise<void> {
        try {
          await window.sakura.miplay.release(deviceId);
        } catch { /* 设备可能已经掉线，收尾这件事本身仍算完成 */ }
        delete statuses.value[deviceId];
        /*
         * 从投放列表摘掉。
         *
         * `filter` 而不是 `splice`：整体替换才会触发数组的响应式更新，
         * `adapter().activeIds` 和卡片 `casting` 都靠它。
         */
        if (activeIds.value.includes(deviceId)) {
          activeIds.value = activeIds.value.filter((item) => item !== deviceId);
        }
      },
    };
  }

  /* ---------- 播放控制 ---------- */

  async function toggle(): Promise<void> {
    if (activeIds.value.length === 0) return;

    /*
     * 独立播放：设备的状态就是真相，播放器完全不参与。
     *
     * 不能走下面的 `player.toggle()` —— 那会去按本机的播放键，而本机放的
     * 是用户自己的另一首歌。暂停时也要把编码循环挂起来（`capture.suspend`），
     * 否则 AU 会一直往一个没人消费的队列里灌，等到恢复时先播一堆旧帧。
     */
    if (standalone.value) {
      const id = activeIds.value[0];
      if (!id) return;
      const status = statuses.value[id];
      // 暂停时 phase 仍是 'streaming'，得看 paused 才知道真在不在放。
      const playing = status?.phase === 'streaming' && status.paused !== true;
      if (playing) {
        await pausePlayback();
        capturePauser?.(true);
      } else {
        await resumePlayback();
        capturePauser?.(false);
      }
      /*
       * **立刻回读这一台的状态。**
       *
       * `pausePlayback` / `resumePlayback` 只发指令、不动 `statuses`，
       * 卡片上的状态词和图标要等下一轮 `statusPoller`（1 秒）才变。
       * 更糟的是连点两下：第二下读到的还是暂停前的旧状态，判定成
       * 「还在放」→ 又发一次 pause，看起来像按钮失灵。
       */
      try {
        const next = await window.sakura.miplay.status(id);
        if (next) statuses.value[id] = next;
      } catch { /* 会话可能刚好断了 */ }
      return;
    }

    if (player.playing) await pausePlayback();
    else await resumePlayback();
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
    const ids = [...activeIds.value];
    if (ids.length === 0) return;

    const targetMs = Math.max(0, Math.round(seconds * 1000));

    /*
     * 三件事，前两件并行，不要串行。
     *
     * 1. 主进程重锚时钟（IPC + 发 TIME_OFFSET 给电视）
     * 2. 渲染进程从 targetMs 重新编码
     *
     * 串行的话用户要等「IPC 往返 + RTSP 往返」才开始编码，
     * 拖一下进度条就多卡几百毫秒。两者互不依赖：
     * 管线推 AU 到主进程队列，主进程什么时候开始发由它自己决定。
     *
     * **多设备时所有设备必须发同一个 targetMs 和同一个 anchorUs**。
     * 位置相同只保证「从第几秒开始」，时间基准相同才保证
     * 「同一时刻开始」——两者缺一，两台设备就还是错位的。
     */
    const anchorUs = ids.length > 1 ? await makeSyncAnchor() : undefined;
    const reanchor = Promise.all(
      ids.map(async (id) => {
        try {
          await window.sakura.miplay.seekToStart(id, targetMs, anchorUs);
        } catch (e) {
          console.warn(`[MiPlay] seek 重锚时钟失败 (${id}):`, e);
        }
      }),
    );
    restartAudio?.(ids, targetMs);

    await reanchor;
  }
  async function pausePlayback(): Promise<void> {
    await Promise.all(
      activeIds.value.map(async (id) => {
        try {
          await window.sakura.miplay.pause(id);
        } catch { /* 单台失败不影响其余 */ }
      }),
    );
  }
  async function resumePlayback(): Promise<void> {
    await Promise.all(
      activeIds.value.map(async (id) => {
        try {
          await window.sakura.miplay.play(id);
        } catch { /* 单台失败不影响其余 */ }
      }),
    );
  }
  /**
   * 只设**一台**设备的音量。
   *
   * 设备卡片上的滑杆走这条：用户拖的是那一张卡片，意图就是「这台声音小一点」，
   * 不该顺带把同组的其它设备也调了。
   *
   * 播放条上的音量是另一回事——那是「投放这一组的整体音量」，
   * 走上面的 `setVolume`（逐台下发，语义本来就是全体）。
   */
  async function setVolumeFor(id: string, level: number): Promise<void> {
    if (!activeIds.value.includes(id)) return;
    try {
      await window.sakura.miplay.setVolume(id, level);
      // 回读，别等 1.5 秒轮询：滑杆松手后数字要立刻跟上（同上一个函数）。
      const next = await window.sakura.miplay.status(id);
      if (next) statuses.value[id] = next;
    } catch {
      /* 会话可能刚好断了 */
    }
  }

  /**
   * 设音量（所有设备）。
   *
   * 多设备时逐台下发，但**每台各自回读自己的状态**——
   * 设备可能把音量夹到自己的上限（有的只到 80），
   * 各设备的最终值本来就可能不同。
   */
  async function setVolume(level: number): Promise<void> {
    const ids = [...activeIds.value];
    if (ids.length === 0) return;
    await Promise.all(
      ids.map(async (id) => {
        try {
          await window.sakura.miplay.setVolume(id, level);
          /*
           * 立刻回读一次，不要等 1.5 秒的轮询。
           *
           * 主进程 `setVolume` 已经把新值写进 `deviceStatus.volume` 了，
           * 这次 `status` 读到的就是刚设的值——滑杆松手后数字立刻跟上，
           * 不会出现「拖到 60，数字还是 -」的中间态。
           */
          const next = await window.sakura.miplay.status(id);
          if (next) statuses.value[id] = next;
        } catch { /* 会话可能刚好断了 */ }
      }),
    );
  }
  /**
   * 静音 / 取消静音（所有设备）。
   *
   * 每台设备**各自记住**静音前的音量（在 session 里），
   * 所以不同设备原本音量不同，取消静音后也各自还原，不会被统一成同一个值。
   */
  async function setMuted(muted: boolean): Promise<void> {
    const ids = [...activeIds.value];
    if (ids.length === 0) return;
    await Promise.all(
      ids.map(async (id) => {
        try {
          await window.sakura.miplay.setMuted(id, muted);
          const next = await window.sakura.miplay.status(id);
          if (next) statuses.value[id] = next;
        } catch { /* 会话可能刚好断了 */ }
      }),
    );
  }
  async function setMediaInfo(title: string, artist: string): Promise<void> {
    await Promise.all(
      activeIds.value.map(async (id) => {
        try {
          await window.sakura.miplay.setMediaInfo(id, title, artist);
        } catch { /* 单台失败不影响其余 */ }
      }),
    );
  }

  /* ---------- 状态轮询 ---------- */

  /**
   * 兜底拉一次所有活跃设备的状态。
   *
   * **只负责「全部停了」的收尾，不逐台摘除。**
   *
   * 逐台摘除是错的：`player.remote` 里的 fanout 组还挂着那台，
   * `activeIds` 却已经不含它，两边状态不一致——fanout 的 `alive()`
   * 仍会往它发指令，`setTargets` 也不再给它推 AU，结果是「设备在
   * 播放列表里但不出声」。
   *
   * 单台掉线的处理交给 `fanout` 的 `onChildLost`（它在 `refresh()`
   * 连续失败时回调）和 `outputFor().stopped`，那两条路径会正确地从
   * 组里摘掉并同步 `activeIds`。
   *
   * 这里只做一件事：所有设备都停了 → 退出投放，恢复本机声音。
   * 那是「一首歌播完」的正常路径，不能让界面卡在远端模式。
   */
  async function pollActive(): Promise<void> {
    const ids = [...activeIds.value];
    if (ids.length === 0) return;

    let alive = 0;
    await Promise.all(
      ids.map(async (id) => {
        try {
          const s = await window.sakura.miplay.status(id);
          if (!s) return;
          statuses.value[s.id] = s;
          if (s.phase !== 'stopped' && s.phase !== 'error') alive++;
        } catch { /* 单台查询失败不算它死了 */ }
      }),
    );

    if (alive > 0) return;

    activeIds.value = [];
    if (player.remote) await player.detachRemote(false);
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
    /**
     * 正在投送中的设备 id（点了投放、还在握手）。
     *
     * 卡片用它显示「投送中」并禁用按钮。和 `activeIds` 分开：
     * 那个是会话已建立，这个只覆盖连接中的那几秒。
     */
    pendingIds,
    activeRenderer,
    // actions
    scan,
    addByAddress,
    cast,
    castCurrent,
    /** 独立播一首：设备只放这首，不接管播放器（曲目右键「投送到设备」）。 */
    castStandalone,
    /** 独立播放的会话；null = 没有。 */
    standalone,
    addTarget,
    setAudioRestarter,
    setCapturePauser,
    outputFor,
    release,
    toggle,
    seek,
    pausePlayback,
    resumePlayback,
    setVolume,
    setVolumeFor,
    setMuted,
    setMediaInfo,
    pollActive,
  };
});
