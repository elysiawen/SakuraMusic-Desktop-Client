import { computed, ref, watch } from 'vue';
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
import { EvidenceBook } from './evidence';
import { createFanoutOutput, isGroupOutput } from './fanout';
import type { RemoteOutput, RemoteStatus } from './output';
import type { LanCastingTrack } from './deviceCard';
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
 * 音量轮询间隔。
 *
 * 比状态轮询慢：用户按遥控器调音量不会像拖进度那样密集，2 秒足够跟上，
 * 而 `GetVolume` 是每台设备一次 SOAP 往返，面板里设备多时这个频率更划算。
 */
const VOLUME_POLL_MS = 2000;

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

/**
 * 秒数转 DLNA 的 `H:MM:SS`。
 *
 * 提到模块级是因为续播定位（`resume.ts`）也要用：它按「设备报的进度」
 * 反复校正，和 `seekOn` 必须拼出同一种格式，否则 IPC 那层的格式校验会拒。
 */
export function formatHms(seconds: number): string {
  const target = Math.max(0, Math.floor(seconds));
  const h = Math.floor(target / 3600);
  const m = Math.floor((target % 3600) / 60);
  const s = target % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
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

  /**
   * 正在投放的目标设备 id 列表（空数组 = 没在投）。
   *
   * 从单个 `activeId` 改成集合是为了「同时投到多台」：投到电视 + 音箱时，
   * 两边都要有状态、都要能单独调音量、都要能被轮询到。
   *
   * 顺序有意义：第一个是「主设备」，单设备时代的所有行为都取它，
   * 这样老路径（卡片、提示语、`activeRenderer`）不用改写。
   */
  const activeIds = ref<string[]>([]);

  /**
   * 已经**断开**（轮询连续失败被摘掉）的设备 id。
   *
   * 和「播完」分开记：`dropRenderer` 把设备摘掉之后 `nowPlaying`
   * 里没数据了，`stopped` 返回 false，播放器既不会切歌也不会退出——
   * 就卡在最后一帧上。
   *
   * 记在这里，`outputFor().lost` 读到就交给播放器彻底退出投放。
   */
  const lostIds = ref<Set<string>>(new Set());

  /*
   * 向跨协议登记表报备：这些设备现在归 DLNA 独占。
   *
   * DLNA 的 `activeIds` 是 rendererId（UDN 拼的 key），不是 IP，
   * 所以要查回 `renderers` 转成 host 再登记——其他协议只认 IP。
   *
   * 转不出来（设备已被移出列表）就跳过那一台，不要让登记表里出现空串。
   */
  watch(activeIds, (ids) => {
    const hosts = ids
      .map((id) => deviceHost(renderers.value.find((r) => r.id === id) ?? {}))
      .filter((h): h is string => !!h);
    setBusy('dlna', hosts);
  });

  /*
   * 注册「按 host 退出」。
   *
   * 别的协议想抢这台设备时，`occupancy` 会回调这里让我们先退。
   * DLNA 的 id 是 UDN 拼的 key，不是 host，要反查 `renderers`。
   */
  registerStopper('dlna', async (host) => {
    const device = renderers.value.find((r) => deviceHost(r) === host);
    if (device && activeIds.value.includes(device.id)) await release(device.id);
  });

  /** 主设备 id：第一个选中的那台。没在投时为 null。 */
  const activeId = computed<string | null>(() => activeIds.value[0] ?? null);

  /**
   * 各设备「正在放的那首」，key 是 rendererId。
   *
   * 以前是一个全局对象（`castingTrack`），因为那时一个协议同一时间只有
   * 一组投送、整组放的必然是同一首。现在两种模式可以并存 —— A 在单次
   * 投一首歌、B 跟着本机放 —— 全局对象会把 B 那首的标题 / 封面 / 时长
   * 一起写到 A 的卡片上。用户看到的就是「我投 B 的时候，A 的状态也跟着
   * 变成桌面端这首了」，而且 A 的进度条总长会突然变成 B 那首的长度。
   *
   * 设备各放各的，状态就该各记各的。
   */
  const castingTracks = ref<Record<string, LanCastingTrack>>({});

  /** 某台设备正在放的那首；没投过是 null。 */
  function castingTrackOf(rendererId: string): LanCastingTrack | null {
    return castingTracks.value[rendererId] ?? null;
  }

  /**
   * 主设备正在放的那首。
   *
   * 留给「这个协议整体在放什么」这类只需要一首的地方用。**卡片不要用它**，
   * 卡片一律走 `castingTrackOf(id)`，否则又会串台。
   */
  const castingTrack = computed<LanCastingTrack | null>(() =>
    activeId.value ? castingTrackOf(activeId.value) : null,
  );

  /**
   * 不能被扫描结果抹掉的设备：正在投放的、以及正被本机接管的。
   *
   * 见 `scan()` 里那段说明——组播是有损的，再扫一次可能就找不到一台
   * 正在正常播放的电视。
   */
  const pinnedIds = computed<Set<string>>(() => {
    const ids = new Set<string>(activeIds.value);
    for (const id of player.remote?.targets ?? []) ids.add(id);
    return ids;
  });

  /** 各设备的实时状态，key 是 rendererId。 */
  const nowPlaying = ref<Record<string, DlnaNowPlaying>>({});
  /** 各设备的音量。`null` 字段表示没读到，不能当成 0。 */
  const volumes = ref<Record<string, DlnaVolume>>({});

  /**
   * 每台设备「这一首」的播放证据。
   *
   * 播完的判定不能只看设备此刻报的值——放完之后它经常把进度和时长一起归零，
   * 那样永远判不出「已经放完」，界面就卡在最后一首上。判定细节在
   * `lan/evidence.ts`，两个协议共用。
   */
  const book = new EvidenceBook();

  /**
   * 正在投送中的设备。
   *
   * **按设备分，不能用一个全局布尔**：多台一起放时 `fanout.playTrack`
   * 会并发给每台各调一次 `castTrack`，全局锁会让第二台直接失败。
   *
   * 用 `ref(new Set())` 而不是裸 Set：`ref` 会把 Set 包成响应式代理，
   * `size` 变化才能驱动下面的 `casting` 重新求值（按钮的禁用状态靠它）。
   */
  const castingIds = ref(new Set<string>());

  /**
   * 正在「投送中」的设备 id —— 用户点了投放、还在连的那段时间。
   *
   * **和 `castingIds` 必须分开，不能合并。** 那个是 `castTrack` 的并发锁：
   * 它一看到 id 在里面就判定「这台已经在投」，直接返回 false。如果在
   * `castCurrent` 入口就往里加，`castTrack` 会被自己挡掉，投放必然失败。
   *
   * 这里只服务于界面：按钮立刻变「投送中」并禁用，防止用户以为没反应
   * 反复点（每点一次就多发一轮 `SetAVTransportURI`）。
   */
  const pendingIds = ref(new Set<string>());

  /** 有没有任何一台正在投送中（界面按钮的禁用状态用）。 */
  const casting = computed(() => castingIds.value.size > 0 || pendingIds.value.size > 0);
  /**
   * 各设备上一次投送走的路线（直连 / 代理），key 是 rendererId。
   *
   * 和 `castingTracks` 同理：全局一个值的话，「A 单次投送 + B 跟随本机」
   * 并存时，B 走代理那条「这首走的是服务器中转」的提示会挂到 A 的卡片上。
   */
  const lastRoutes = ref<Record<string, 'direct' | 'proxy'>>({});

  /** 某台设备上一次投送走的是直连还是代理；没投过是 null。 */
  function lastRouteOf(rendererId: string): 'direct' | 'proxy' | null {
    return lastRoutes.value[rendererId] ?? null;
  }

  /** 主设备的投送路线。卡片请用 `lastRouteOf(id)`。 */
  const lastRoute = computed<'direct' | 'proxy' | null>(() =>
    activeId.value ? lastRouteOf(activeId.value) : null,
  );

  /** 同步开关状态；由 DevicesView 在配置变化时调用。 */
  function setEnabled(next: boolean): void {
    if (enabled.value === next) return;
    enabled.value = next;
    if (!next) {
      /*
       * **先拍一张快照，再解除接管。**
       *
       * `detachRemote` 会**同步**把 `player.remote` 置空（它不等设备回包），
       * 之后再读 `targets` 只会拿到空数组，下面「哪些设备还没被停过」
       * 就算错了——接管中的那几台会被当成独立播放的，收到第二条 Stop。
       */
      const owned = [...(player.remote?.targets ?? [])];
      const solo = [...activeIds.value].filter((item) => !owned.includes(item));

      /*
       * 关掉时如果这些设备正接管播放器，必须先解除接管：
       * 否则 `player.remote` 还指着它们，控制条停在远端模式，
       * 但设备列表已经清空——用户既看不到设备，也停不掉声音。
       *
       * 判断用 `targets` 而不是 `id`：多台设备合成一个输出时，
       * `remote.id` 是合成值，拿它和单台 id 比永远不相等。
       */
      if (owned.some((id) => activeIds.value.includes(id))) {
        void player.detachRemote(false);
      }

      /*
       * 独立播放的那几台要自己发 stop。
       *
       * `detachRemote` 只收接管组里的设备。下面紧接着就 `activeIds = []`、
       * `renderers = []` 了 —— 从那之后没有任何东西记得这几台，轮询也停了，
       * 电视会一直响到用户自己去关电源。
       *
       * 只停「不在接管组里」的：接管中的那几台已经被 `detachRemote` 停过一次，
       * 再发一遍就是同一条 Stop 发两次（部分机型会回 701 错误）。
       */
      if (solo.length > 0) {
        void Promise.all(
          solo.map((item) => api().stop(item).catch(() => { /* 设备可能已掉线 */ })),
        );
      }

      // 关掉：停轮询、清列表、退出投放状态。
      stopPolling();
      volumePoller.stop();
      renderers.value = [];
      nowPlaying.value = {};
      volumes.value = {};
      activeIds.value = [];
      castingTracks.value = {};
      lastRoutes.value = {};
      scanned.value = false;
      book.clear();
      lastPosition.clear();
    }
  }

  const hasDevices = computed(() => renderers.value.length > 0);
  const activeRenderer = computed(
    () => renderers.value.find((item) => item.id === activeId.value) ?? null,
  );
  const activeState = computed<DlnaNowPlaying | null>(() =>
    activeId.value ? (nowPlaying.value[activeId.value] ?? null) : null,
  );

  /** 正在投放的全部设备（按选中顺序）。 */
  const activeRenderers = computed(() =>
    activeIds.value
      .map((id) => renderers.value.find((item) => item.id === id))
      .filter((item): item is DlnaRenderer => item !== undefined),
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

  /**
   * 把一台设备并进列表（增量发现）。
   *
   * 同一台设备可能被推多次（组播 + 广播两条路都回了 M-SEARCH，
   * 加上每台拉描述时的重复），按 id 合并而不是盲目 push。
   */
  function mergeRenderer(device: DlnaRenderer): void {
    const idx = renderers.value.findIndex((item) => item.id === device.id);
    if (idx < 0) {
      renderers.value.push(device);
      return;
    }
    const existing = renderers.value[idx];
    renderers.value[idx] = {
      ...existing,
      ...device,
      // 名字退回 IP 时不覆盖已有的好名字
      name: device.name && device.name !== device.address ? device.name : existing.name,
      model: device.model || existing.model,
      manufacturer: device.manufacturer || existing.manufacturer,
    };
  }

  async function scan(): Promise<void> {
    // 关掉时不该发组播：主进程会直接拒绝，这里先挡一层省一次往返。
    if (!enabled.value || scanning.value) return;
    scanning.value = true;
    error.value = '';
    try {
      const dlna = api();
      /*
       * 设备靠 `onRendererFound` 增量进列表，这里只拿最终全集做收尾对齐
       * 和本机地址。用户不用等整轮跑完才看到第一台设备。
       */
      const [found, addresses] = await Promise.all([
        dlna.discover(3000),
        dlna.localAddresses().catch(() => []),
      ]);
      /*
       * **再按 id 去重一次。**
       *
       * 主进程已经按 LOCATION 去过重了，这里兜底是为了挡住「主进程版本
       * 比渲染进程旧」或以后新增发现路径时忘记去重的情况。
       *
       * 重复卡片的代价不只是难看：两张卡的 `activeId` 判定、音量轮询、
       * 投放目标选择全都会各算一份，用户点「投放」时可能投到同一个
       * 设备的两个不同 id 上。
       */
      const seen = new Set<string>();
      const fresh = found.filter((item) => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      });
      /*
       * **正在投放的设备不能被这次扫描抹掉。**
       *
       * 组播是有损的：同一台电视再扫一次可能不回 SSDP 响应（刚休眠、
       * 丢了一个包、路由器开了客户端隔离）。整批替换会把它从列表里
       * 删掉，可投放其实还在正常跑 —— 用户从曲目右键投过去，再回到
       * 设备页，看到的是一张空列表，连「退出投放」的入口都找不到。
       *
       * 所以按旧数据保留：它这次没回包不代表它不在了，下一轮真的回来了
       * 会自然被 `fresh` 里的新数据覆盖。
       */
      const kept = renderers.value.filter(
        (item) => pinnedIds.value.has(item.id) && !seen.has(item.id),
      );
      renderers.value = kept.length > 0 ? [...fresh, ...kept] : fresh;
      localAddresses.value = addresses;
      scanned.value = true;

      /*
       * 扫到设备就开始跟音量。
       *
       * 这一步不能省：音量轮询的 `targets` 读的就是 `renderers`，
       * 列表空的时候它每轮都跳过。扫描是唯一会填充列表的地方，
       * 所以启动点放在这里最可靠——不管用户是先开面板还是先投设备。
       *
       * 判据用 `renderers` 而不是 `found`：离开设备页时 `dispose()` 会把
       * 音量轮询停掉，回来时如果这轮恰好没扫到任何设备（组播丢包），
       * 光看 `found` 就不会重启，卡片上的音量从此停在破折号上。
       * 而正在投放的那几台被 `pinnedIds` 保留了下来，列表并不空。
       */
      if (renderers.value.length > 0) volumePoller.start();

      /*
       * 扫完顺手取一次监听状态：1900 被占用时列表必然是空的，但那是
       * 协议层失败，不是「局域网里没有设备」。不区分的话用户只会看到
       * 「没有找到设备」，完全不知道是别的 DLNA 软件在抢端口。
       */
      error.value = await dlna.listenError().catch(() => '');
    } catch (cause) {
      error.value = describe(cause);
      // 扫描失败不该清空已有列表：可能只是这次组播丢了。
    } finally {
      scanning.value = false;
    }
  }

  /** 打开面板时调用：有结果就直接用，没结果才扫。 */
  const ensureScanned = createScanGate(scanned, scan);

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

  /**
   * 把当前播放的这首投到一组设备。
   *
   * 单台时行为和以前完全一样（`castCurrent('a')` 就是投一台）；
   * 传多台时它们会合成**一个**远端输出交给 `player`——对 `player` 来说
   * 这仍然只是「一台设备」，切歌、暂停、进度、音量全都照旧走同一套逻辑。
   */
  async function castCurrent(rendererIds: string | string[]): Promise<boolean> {
    const track = player.current;
    if (!track) {
      toast.error('当前没有在放的歌');
      return false;
    }
    const ids = (Array.isArray(rendererIds) ? rendererIds : [rendererIds]).filter(Boolean);
    if (ids.length === 0) return false;

    /*
     * **入口就置「投送中」，别等 `castTrack`。**
     *
     * 从点击到设备真的连上要好几步：可能弹「接管确认」、冷启动要先解析
     * 音频地址、还要等设备的 SOAP 往返。这期间界面如果什么都不显示，
     * 用户会以为没反应，反复点投放——每点一次就多发一轮
     * `SetAVTransportURI`，设备端反而更容易乱。
     *
     * `castTrack` 内部也会往 `castingIds` 里加，但那是后面的事；
     * 这里先占上 `pendingIds`，按钮立刻变成「投送中」并禁用。
     *
     * **不能往 `castingIds` 里加**：那是 `castTrack` 的并发锁，
     * 它看到 id 在里面就判定「这台已经在投」直接返回 false，
     * 投放会被自己挡掉。
     *
     * `finally` 里统一清：中途任何一步失败（用户取消、设备拒绝）都要
     * 把按钮恢复，否则会永远停在「投送中」。
     */
    for (const id of ids) pendingIds.value.add(id);
    try {
      /*
       * 先问一句：这些设备里有没有正被别的协议占着的？
       *
       * 一台小米电视同时支持三个协议，用户可能在妙播上放着，又想用
       * DLNA 推。直接抢会让老会话断得莫名其妙，所以问清楚再动手。
       */
      if (!(await confirmTakeovers('dlna', ids))) return false;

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
       * 走 attachRemote 而不是直接 castTrack：这样设备会**接管**本机播放器，
       * 之后控制条的播放/暂停/进度/切歌都会转给它，而不是各放各的。
       */
      const attached = await player.attachRemote(outputFor(ids));
      if (!attached) {
        /*
         * **把刚投出去的设备停掉。**
         *
         * `attachRemote` 内部已经逐台 `playTrack` → `castTrack` 发了
         * `SetAVTransportURI` + `Play`（设备真的开始放了）。直接返回的话
         * `activeIds` 没设、卡片显示「未投放」，设备却还在响——用户看到的
         * 和实际状态不一致，而且再点一次投放会重复下发一遍。
         */
        await Promise.all(
          ids.map(async (item) => {
            try {
              await api().stop(item);
            } catch { /* 设备可能本来就没起来 */ }
            book.forget(item);
            lastPosition.delete(item);
            delete nowPlaying.value[item];
          }),
        );
        return false;
      }
      return true;
    } finally {
      /*
       * 无论成败都清「投送中」。
       *
       * 不清的话，用户取消接管、设备拒绝、网络超时这些路径会把按钮
       * 永远停在「投送中」并禁用——比原来「没反应」更糟。
       *
       * 成功后 `castTrack` 已经把 id 放进 `activeIds`，卡片走的是
       * 「投放中」那套渲染，不再看 `pendingIds`，所以这里清掉不会闪。
       */
      for (const id of ids) pendingIds.value.delete(id);
    }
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
        console.log('[DLNA] 用户取消接管:', name);
        return false;
      }
      const owner = busyOwner(host);
      if (owner && owner !== protocol) {
        console.log(`[DLNA] 让 ${owner} 退出 ${name}`);
        await stopOwner(host!, owner);
      }
    }
    return true;
  }

  async function castTrack(rendererId: string, track: UnifiedTrack): Promise<boolean> {
    const input = toInput(track);
    if (!input) {
      toast.error('这首歌没有可用的音频来源');
      return false;
    }
    /*
     * 锁必须按设备分，不能用一个全局标志。
     *
     * 多台一起放时 `fanout.playTrack` 会**并发**给每台调这个方法；
     * 用全局锁的话第二台一进来就看到「正在投放」，直接返回 false——
     * 表现是「点了第二台没反应」，而且不报错，最难查的那种。
     */
    if (castingIds.value.has(rendererId)) return false;

    castingIds.value.add(rendererId);
    try {
      /*
       * 每首新歌都要重置播放证据：上一首的「最远进度」留着的话，
       * 新歌一开播就会被判成「已经到了尾部」，直接跳到下一首。
       */
      book.reset(rendererId, input.durationMs / 1000);
      // 同理清掉「上次进度」：留着的话新歌从 0 起播时，
      // 设备报 TRANSITIONING 就再也不会被校正成「在播」。
      lastPosition.delete(rendererId);

      const result = await api().cast(rendererId, input, player.quality);
      if (!result.ok) {
        toast.error(result.error || '投放失败');
        return false;
      }

      /*
       * 记进投放集合。
       *
       * 已经在投的别的设备要留着——多设备投放时 `playTrack` 会对每台
       * 各调一次 `castTrack`，如果这里整体覆盖，第一台刚记上就被
       * 第二台挤掉了，结果只有最后一台有状态。
       *
       * 这里读-写之间没有 `await`，是同步完成的，所以不会丢写。
       * 真正需要小心的并发写状态表在 `refresh()` 里
       * （`nowPlaying.value[id] = ...`，那里跨了 await），
       * 见那处的注释。
       */
      if (!activeIds.value.includes(rendererId)) {
        activeIds.value = [...activeIds.value, rendererId];
      }
      /*
       * 按设备记。整组投送时每台的 `castTrack` 会各调一次，写同一个
       * 全局对象的话最后写的那台覆盖前面的——但那时整组放的是同一首，
       * 看不出问题；一旦有设备在单次投送（放的是别的歌），就会串台。
       */
      castingTracks.value[rendererId] = {
        title: input.title,
        artists: input.artist,
        cover: input.cover,
        // 设备不报总时长时，卡片上的进度条靠它画。
        durationMs: input.durationMs,
      };
      lastRoutes.value[rendererId] = result.route;

      // 设备声明不支持这个容器时仍然投了——提醒一句，不然用户只会看到「没声音」。
      if (!result.mimeSupported) {
        toast.error(`设备可能不支持 ${result.mime} 格式`);
      }

      // 投送成功立刻拉一次状态，别让界面空 1.5 秒。
      await refresh(rendererId);
      /*
       * 接管模式下也保持轮询：卡片要显示「播放中 / 进度 / 音量」，
       * 那些数据只在 `nowPlaying` 里。player 的轮询调的就是这里的
       * `refresh`，两边共用同一份数据，不会重复问设备。
       */
      startPolling();
      return true;
    } catch (cause) {
      toast.error(describe(cause));
      return false;
    } finally {
      castingIds.value.delete(rendererId);
    }
  }

  /**
   * 独立播一首：设备自己取流、自己放，**不接管本机播放器**。
   *
   * 和 [castCurrent] 只差「接管」两个字，但界面上是两套东西：
   *
   * - `castCurrent` 让设备成为播放器的输出端 —— 之后切歌、暂停、进度都由
   *   底栏说了算，卡片上那条进度条反而要藏起来（见 `showProgress`），
   *   否则同一份数据画两遍；
   * - 这里只把一首歌的地址交给设备，本机播放器完全不参与。于是卡片上
   *   出现它自己的进度条，播放/暂停/拖动也只影响这台设备。
   *
   * 什么时候用哪条：设备页点「投放」= 接管（`castCurrent`）；
   * 曲目右键「投送到设备」= 独立播这一首（这里）。
   *
   * **两条路可以并存**：跟随组的设备继续跟着本机放，同时另一台单次投
   * 一首自己的歌。设备各拉各的流，DLNA 天然支持。
   *
   * 唯一的限制是**单次只有一台**：`activeId`、卡片上那套「正在放」、
   * 退出投放的粒度都是按一台设计的。所以投送新设备前要把同协议**别的
   * 单次会话**收干净；跟随组一台都不动。
   */
  async function castStandalone(rendererId: string, track: UnifiedTrack): Promise<boolean> {
    // 这台设备可能正被妙播占着（小米电视三个协议都支持），先问一句再抢。
    if (!(await confirmTakeovers('dlna', [rendererId]))) return false;

    /*
     * 这台如果正在**接管播放器**，把它从接管组里**单独**摘出来。
     *
     * 用 `removeRemoteTarget` 而不是 `detachRemote`：后者会把整组都断掉，
     * 而用户只是想让这一台改放另一首歌，别的跟随设备不该被牵连。
     */
    if (player.remote?.targets.includes(rendererId)) {
      await player.removeRemoteTarget(rendererId);
    }

    /*
     * 收掉同协议**别的单次会话**（跟随组跳过）。
     *
     * 注意读 `activeIds` 要在上面那步之后：`removeRemoteTarget` 已经
     * 把这台从集合里摘掉了，摘之前读会把刚处理过的那台又算一遍。
     */
    const following = player.remote?.targets ?? [];
    for (const other of [...activeIds.value]) {
      if (other === rendererId || following.includes(other)) continue;
      await release(other);
    }

    return castTrack(rendererId, track);
  }

  /* ---------------- 状态轮询 ---------------- */
  /**
   * 每台设备上一次看到的进度，用来判断「声音到底在不在走」。
   *
   * key 是 rendererId，值是上次的秒数。设备报 `TRANSITIONING` 时
   * 只能靠它区分「真在缓冲」和「其实在播」。
   */
  const lastPosition = new Map<string, number>();

  /**
   * 把设备上报的原始状态校正成真实状态。
   *
   * 为什么需要这一步：实测那台 Redmi 电视起播后会**长期停在
   * `TRANSITIONING`**，但声音已经在放了。界面照着报「缓冲中」，
   * 用户会以为卡住了，反复去点播放。
   *
   * 判断依据是进度有没有推进：1.5 秒的轮询间隔里，如果 position
   * 涨了，说明音频在正常解码输出，那就是在播，不是缓冲。
   */
  function inferPlayback(rendererId: string, state: DlnaNowPlaying): DlnaNowPlaying {
    const previous = lastPosition.get(rendererId);
    lastPosition.set(rendererId, state.positionSeconds);

    /*
     * 设备自己报了传输错误（解码失败、URI 不可达等）：这是硬失败，
     * 别拿进度推进去覆盖它，否则界面会一直显示「播放中」但没声音。
     */
    if (state.transportStatus === 'ERROR_OCCURRED') return state;

    /*
     * 只有 TRANSITIONING 需要校正，其它状态设备报得准。
     * 例外是 STOPPED：有些设备在播完最后一首后报 STOPPED 但进度还在动
     * （比如接着播下一首的过渡期），进度推进同样说明在播。
     */
    if (state.state !== 'TRANSITIONING' && state.state !== 'STOPPED') return state;

    // 没有上一轮数据（刚开始轮询）：先按设备说的来。
    if (previous === undefined) return state;

    /*
     * 进度推进了 = 真的在播。
     *
     * 但**曲末不能这么校正**：设备放完一首时也会报 `TRANSITIONING`，
     * 而这时 `RelTime` 常被它自己归零，看着像「进度在推进」——一校正，
     * 这一帧就变成 `PLAYING`，播完判定（要求不是 `PLAYING`）当场失效，
     * 自动切歌永远等不到。表现正是「有时候播完不会播放下一首」。
     *
     * 判据：进度**大幅倒退**（回到开头附近）说明是收尾/换曲，不是缓冲。
     */
    const rewound = previous > 5 && state.positionSeconds < previous - 5;
    if (rewound) return state;

    if (state.positionSeconds > previous) {
      return { ...state, state: 'PLAYING' };
    }

    return state;
  }

  /**
   * 这台设备是不是正在**接管本机播放器**。
   *
   * 接管时「这一首放完了」是交给 `player` 消费的（`outputFor().stopped`
   * 读的就是同一份证据，播放器据此切下一首），我们不能抢先收摊。
   *
   * 不接管 = 独立播放（曲目右键「投送到设备」）：没有队列、没有下一首，
   * 放完就该退出投送，见 `refresh()` 末尾。
   */
  function ownedByPlayer(rendererId: string): boolean {
    return player.remote?.targets.includes(rendererId) === true;
  }

  async function refresh(rendererId: string): Promise<void> {
    try {
      const [state, volume] = await Promise.all([
        api().nowPlaying(rendererId),
        api().getVolume(rendererId).catch(() => null),
      ]);
      const corrected = inferPlayback(rendererId, state);
      const sample = {
        state: corrected.state,
        positionSeconds: corrected.positionSeconds,
        durationSeconds: corrected.durationSeconds,
        errored: corrected.transportStatus === 'ERROR_OCCURRED',
      };
      // 先记证据再发布状态：`output.stopped` 读的就是这份证据。
      book.note(rendererId, sample);
      /*
       * **直接改属性，不要整体替换对象。**
       *
       * 写成 `nowPlaying.value = { ...nowPlaying.value, [id]: corrected }`
       * 是读-改-写：多台设备并发 `refresh` 时（投送多台、轮询同一轮），
       * 两个调用都可能在 `await api().nowPlaying()` 处挂起，醒来后
       * 各自拿着**旧的**快照展开再赋值——后写的把先写的整台设备抹掉。
       *
       * 后果：被抹掉的那台 `nowPlaying[id]` 变成 undefined，
       * `singleOutputFor.refresh()` 返回 false，卡片显示「未投放」，
       * 而设备其实在正常播放。这正是用户说的
       * **「一台在放，另一台不在放」**。
       *
       * `nowPlaying.value` 是 `reactive`/`ref` 包的对象，逐键赋值同样
       * 触发响应式更新，而且不会互相覆盖。
       */
      nowPlaying.value[rendererId] = corrected;
      if (hasVolume(volume)) applyDeviceVolume(rendererId, volume);
      poller.succeed(rendererId);

      /*
       * **独立播放：这一首放完就退出投送，不自动切下一首。**
       *
       * 接管模式由 `player` 读 `outputFor().stopped` 决定切歌，那条路不用管。
       * 独立播放时播放器完全没参与，也没有「下一首」这回事——用户点的是
       * 「把这一首投过去」，放完就该收摊：停掉设备、卡片回到空闲，
       * 本机继续放自己的歌。
       *
       * 不收尾的话设备会停在最后一帧，卡片一直显示「播放中」，
       * 只能靠用户自己点退出。
       *
       * **要求 `samples >= 3` 才认。** 刚 `SetAVTransportURI` 的头一两轮里，
       * 有些渲染器还在报**上一首**的进度和时长（`RelTime` 没归零）。
       * 那种样本在「上一首刚好播到尾部」时会凑出一条完整的「播完」证据
       * （进度到过尾部 + 状态 STOPPED），新歌一投上去就被当场收掉。
       * `book.note` 里的陈旧样本过滤只挡「进度超过本曲时长」这一种，
       * 挡不住这种——多等两轮就完全避开了（一首歌几分钟，不差这三秒）。
       */
      const evidence = book.get(rendererId);
      if (
        (evidence?.samples ?? 0) >= 3 &&
        !ownedByPlayer(rendererId) &&
        book.ended(rendererId, sample)
      ) {
        console.log(`[DLNA] 独立播放已播完，退出投送: ${rendererId}`);
        void release(rendererId);
      }
    } catch {
      poller.fail(rendererId);
    }
  }

  /**
   * 一台设备连续失败到阈值：把它从投放集合里摘掉。
   *
   * 不摘的话它会一直挂在 `activeIds` 里，而它已经不再被轮询——
   * 状态永远停在最后一帧，界面显示「播放中」但实际早断电了。
   * 其余设备继续放，不受影响。
   */
  function dropRenderer(rendererId: string, silent = false): void {
    if (!activeIds.value.includes(rendererId)) return;
    const name = renderers.value.find((item) => item.id === rendererId)?.name ?? '设备';

    /*
     * 标记「断开」。
     *
     * `silent=true` 是用户主动退出这台，不算断开——那时候播放器
     * 会正常走 `removeRemoteTarget`，不需要额外的退出信号。
     *
     * `silent=false` 是轮询连续失败（`onGiveUp`）或设备掉线，
     * 这才是「意外退出」，要让播放器彻底退出投放而不是卡住。
     */
    if (!silent) {
      lostIds.value = new Set([...lostIds.value, rendererId]);
    }

    activeIds.value = activeIds.value.filter((id) => id !== rendererId);
    book.forget(rendererId);
    lastPosition.delete(rendererId);
    // 这台记的那首也一并清掉：不清的话下次投同一台时卡片会闪一下旧歌名。
    delete castingTracks.value[rendererId];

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
      if (remote.has(rendererId)) remote.remove(rendererId);
      if (remote.children.length === 0) {
        void player.detachRemote(false);
      }
    } else if (remote && remote.id === rendererId) {
      void player.detachRemote(false);
    }

    if (activeIds.value.length === 0) {
      castingTracks.value = {};
      lastRoutes.value = {};
      stopPolling();
    }
    if (!silent) toast.error(`「${name}」没有响应，已从投放中移除`);
  }

  /**
   * 状态轮询。
   *
   * 间隔 1.5 秒：局域网里一次 `GetPositionInfo` 只有几百字节，这个频率
   * 足够跟上遥控器。`restartOnStart: false` —— 投送前已经手动 `refresh`
   * 过一次，表在跑就别重设相位。
   *
   * `targets` 只给正在投放的设备：传输状态（在放什么、进度）只有它们
   * 才有意义，对一台没在投的设备反复问 `GetPositionInfo` 纯属浪费。
   * **音量走另一个表**，见下面的 `volumePoller`。
   */
  const poller = createLanPoller({
    intervalMs: POLL_MS,
    maxFailures: MAX_POLL_FAILURES,
    restartOnStart: false,
    targets: () => activeIds.value,
    tick: refresh,
    onGiveUp: dropRenderer,
  });

  /**
   * 音量轮询。
   *
   * 为什么单独一张表：用户调音量**最常见的场景恰恰是没在投放的时候**——
   * 拿遥控器把电视声音调小，或者投完退出投放后又去按了遥控器。这些时候
   * `activeIds` 是空的，上面那个 poller 什么都不做，界面上的音量就永远停在
   * 上一次读到的值。
   *
   * 只问「面板里显示着、但没在投放」的设备：正在投放的那些已经由上面
   * 的 `refresh` 每轮顺带读了音量（`GetVolume` 和 `GetPositionInfo` 并发），
   * 这里再读一遍等于把同一台设备每秒问两遍，电视的 SOAP 处理很吃力。
   *
   * **还要排除被其他协议占用的设备。** 一台小米电视同时支持 MiPlay 和
   * DLNA，用户用 MiPlay 投送时它仍留在 DLNA 的设备列表里（那是之前扫描
   * 到的），于是这里每秒问它一次音量。两个后果：
   *   - MiPlay 只接受一个控制连接，SOAP 请求会干扰投送；
   *   - DLNA 的设备缓存可能在开关切换时被清空过，每次轮询都在主进程抛
   *     「设备不在列表里，请先扫描」，一秒一条把日志刷满。
   *
   * 失败也不摘设备——音量读不到不代表掉线，多半只是它这会儿不接受这个 action。
   */
  const volumePoller = createLanPoller({
    intervalMs: VOLUME_POLL_MS,
    maxFailures: Number.POSITIVE_INFINITY,
    restartOnStart: false,
    targets: () =>
      renderers.value
        .filter((item) => !activeIds.value.includes(item.id))
        // 被别的协议占着的设备不要碰（见 occupancy.ts）
        .filter((item) => isFree('dlna', deviceHost(item)))
        .map((item) => item.id),
    tick: async (rendererId) => {
      try {
        const volume = await api().getVolume(rendererId);
        /*
         * 只在真读到音量时才写回。
         *
         * `getVolume` 现在对「读不到」返回 `{ volume: null, mute: null }`
         * 而不是抛错，直接 apply 会把卡片上已有的数字抹成「-」。
         * 设备暂时不答时保留上一次的有效值，体验更稳。
         */
        if (hasVolume(volume)) applyDeviceVolume(rendererId, volume);
      } catch {
        // 音量读不到不是掉线，只是这台设备这会儿没答。静默跳过。
      }
    },
  });

  const startPolling = (): void => poller.start();
  const stopPolling = (): void => poller.stop();

  /*
   * 订阅增量发现。
   *
   * **必须放在 `volumePoller` 定义之后**：这是 setup 顶层，`const` 在
   * 声明前访问会撞 TDZ（`Cannot access 'volumePoller' before initialization`）。
   *
   * 只订阅一次、永不取消：store 是单例，订阅跟着应用生命周期走。
   * 不要挂在 `dispose()` 上——那是「离开设备页」时调的，取消了
   * 下次回来就收不到增量。
   */
  if (typeof window !== 'undefined' && window.sakura?.dlna?.onRendererFound) {
    window.sakura.dlna.onRendererFound((device) => {
      if (!enabled.value) return;
      mergeRenderer(device);
      /*
       * 有设备就起音量轮询。
       *
       * `scan()` 要等整轮结束才 `volumePoller.start()`，增量发现让
       * 设备提前几秒进列表，音量轮询也该跟着提前——否则卡片上的
       * 音量会空白几秒。
       */
      volumePoller.start();
    });
  }

  /* ---------------- 传输控制 ---------------- */

  /**
   * 对全部投放中的设备广播一个动作。单设备时退化成一次调用。
   *
   * ## 多设备同步的现实
   *
   * DLNA 和 MiPlay 的本质不同：设备自己按 URL 拉流、自己解码播放，
   * 我们手里没有 `TIME_OFFSET` 这种时间基准可以下发。能做的只有
   * **让指令尽可能同时到达**。
   *
   * `Promise.all` 已经把 IPC 发出压在同一批微任务里，剩下的抖动来自
   * 主进程对每台设备各自的 SOAP 往返（HTTP 请求 + 设备响应），
   * 这个我们控制不了——设备什么时候执行 `Seek` 是它自己的事。
   *
   * 所以 DLNA 的同步下限就是「指令同时发出」，实际误差取决于设备。
   * 不假装能做到 MiPlay 那种毫秒级对齐。
   */
  async function broadcastPer<T>(fn: (id: string) => Promise<T>): Promise<void> {
    const ids = activeIds.value;
    if (ids.length === 0) return;
    /*
     * 先建好所有 promise，再一起 await。
     *
     * 直接在 `map` 里 `await` 会让第二台的请求等第一台的响应回来才发出，
     * 那就是串行了——十台设备能差出好几秒。
     *
     * 写成两段：`map` 只负责发起（同步跑完，所有请求同时入队），
     * `Promise.all` 负责等结果。
     */
    const pending = ids.map(async (id) => {
      try {
        await fn(id);
      } catch (cause) {
        toast.error(describe(cause));
      }
    });
    await Promise.all(pending);
  }

  async function play(): Promise<void> {
    await broadcastPer(async (id) => {
      await api().play(id);
      await refresh(id);
    });
  }

  async function pause(): Promise<void> {
    await broadcastPer(async (id) => {
      await api().pause(id);
      await refresh(id);
    });
  }

  async function toggle(): Promise<void> {
    /*
     * 用「主设备」状态判定：多设备下要么全在放要么全在停，
     * 拿第一台当代表就行——fanout.playTrack 是并发推的，正常情况下同步。
     */
    if (isCasting.value) await pause();
    else await play();
  }

  /**
   * 只切换**这一台**的播放 / 暂停。
   *
   * 单次投送的卡片走这里，不走 `toggle()`：`toggle()` 会 `broadcastPer`
   * 到全部 `activeIds`，而那时组里可能还挂着跟随本机的设备——按 A 的
   * 暂停键，B 也跟着停了。
   *
   * 判定用这台自己的状态，不是主设备的。
   */
  async function toggleFor(rendererId: string): Promise<void> {
    const playing = nowPlaying.value[rendererId]?.state === 'PLAYING';
    try {
      if (playing) await api().pause(rendererId);
      else await api().play(rendererId);
      await refresh(rendererId);
    } catch (cause) {
      toast.error(describe(cause));
    }
  }

  async function stop(): Promise<void> {
    await broadcastPer(async (id) => {
      await api().stop(id);
      await refresh(id);
    });
  }

  async function seek(seconds: number): Promise<void> {
    await broadcastPer(async (id) => {
      await seekOn(id, seconds);
    });
  }

  /** 对指定设备 seek，不依赖 `activeId`。远端输出模式下用它。 */
  async function seekOn(rendererId: string, seconds: number): Promise<void> {
    try {
      await api().seek(rendererId, formatHms(seconds));
      await refresh(rendererId);
    } catch (cause) {
      toast.error(describe(cause));
    }
  }

  /**
   * 退出投放：停掉设备并清空本地状态。
   *
   * @param id 只退这一台；不传则退出全部
   */
  async function release(id?: string): Promise<void> {
    /*
     * **不传 id = 逐台退，不是「合成一次全退」。**
     *
     * 以前这里把「全退」直接映射成 `stopPolling()` + `detachRemote(false)`。
     * 那时一个协议同一时间只有一组投送，这个等价成立。现在可以
     * 「A 单次投送 + B 跟随本机」并存，而 `detachRemote` **只收组里的设备**：
     *
     *   - B 停了、退出了接管；
     *   - A 还留在 `activeIds` 里，可轮询已经被停掉 —— 没人再问它的状态，
     *     设备其实还在响，卡片永远停在最后一帧，也没有任何入口能停它。
     *
     * 逐台走下面那条路径就不会有这个问题：每台都按「它在不在接管组里」
     * 各自选路（接管中的交给 `player`，独立播放的自己发 stop）。
     */
    if (id === undefined) {
      for (const item of [...activeIds.value]) {
        // 单台收尾失败不能中断其余：全退这件事本身仍然要尽力做完。
        try {
          await release(item);
        } catch { /* 忽略 */ }
      }
      return;
    }

    const all = [...activeIds.value];
    if (all.length === 0) return;
    // 指定了 id 但它不在投放列表里 → 什么都不做（见 miplay.release 的说明）
    if (!all.includes(id)) return;
    const ids = [id];
    const remaining = all.filter((item) => !ids.includes(item));
    const single = remaining.length > 0;

    /*
     * 这台正在接管播放器时交给 `player` 收尾，**收完直接返回**。
     *
     * 两条子路径都由 player 侧完整处理了「停设备 + 清状态」：
     *
     *   - 还有别的设备在投 → `removeRemoteTarget` → `child.release()`
     *     （`outputFor().release()` 里已经发 stop、摘 activeIds、删 statuses）
     *   - 它是最后一台     → `detachRemote` → `fanout.release()` → 每台 `child.release()`
     *
     * 之前这里收完还往下走，又发了一遍 `api().stop()`
     * ——同一台设备收到两条 Stop。而且 `activeIds.value = remaining`
     * 是在 `outputFor.release()` 已经改过 `activeIds` 之后才执行的，
     * 拿的是**进函数时的旧快照**，会把中途新加的设备覆盖掉。
     *
     * 用 `targets` 判断而不是 `id`：多设备时 `remote.id` 是合成值。
     */
    if (player.remote?.targets.some((item) => ids.includes(item))) {
      if (single) {
        /*
         * 只退一台：`removeRemoteTarget` 只摘那一台，其余继续放。
         * 不能走 `detachRemote`——那会把还在放的设备一起停掉。
         */
        for (const item of ids) {
          await player.removeRemoteTarget(item).catch(() => { /* 已摘 */ });
        }
      } else {
        stopPolling();
        await player.detachRemote(false);
      }
      return;
    }

    /*
     * **只有全退才停表。**
     *
     * 以前这里无条件 `stopPolling()`：那时一个协议同一时间只有一组投送，
     * 退一台就等于全退。现在可以「A 单次投送 + B 跟随本机」并存，
     * 退掉 A 时把表停了，B 的进度/状态就再也不更新了。
     */
    activeIds.value = remaining;
    if (remaining.length === 0) {
      stopPolling();
      lastRoutes.value = {};
    }
    for (const item of ids) {
      delete castingTracks.value[item];
      delete lastRoutes.value[item];
      book.forget(item);
      lastPosition.delete(item);
    }
    // 并发停：串行要等好几轮往返，用户点完电视还在响。
    await Promise.all(
      ids.map(async (item) => {
        try {
          await api().stop(item);
        } catch {
          // 设备可能已经掉线，退出投放这件事本身仍然算完成。
        }
      }),
    );
  }

  /* ---------------- 远端输出适配器 ---------------- */

  /**
   * 把一台或多台设备包装成 `player` 能用的远端输出。
   *
   * 这一层是「设备接管播放」的关键：`player` 只认 `RemoteOutput` 接口，
   * 不需要知道 DLNA 的 SOAP 细节。切歌、进度、音量都从这里转下去。
   *
   * 多台时交给 `createFanoutOutput` 合并——`player` 仍然只看到「一台设备」，
   * 所以切歌、播完判定、单曲循环这些逻辑一行都不用为多设备再写一遍。
   */
  function outputFor(rendererIds: string | string[]): RemoteOutput {
    const ids = (Array.isArray(rendererIds) ? rendererIds : [rendererIds]).filter(Boolean);
    const children = ids.map((id) => singleOutputFor(id));
    if (children.length === 1) return children[0];

    // 名字由 `createFanoutOutput` 动态算：组里随时可能再加一台。
    return createFanoutOutput(children, { onChildLost: dropRenderer });
  }

  /** 单台设备的远端输出。 */
  function singleOutputFor(rendererId: string): RemoteOutput {
    const renderer = renderers.value.find((item) => item.id === rendererId);
    let released = false;

    return {
      id: rendererId,
      label: renderer?.name ?? 'DLNA 设备',
      targets: [rendererId],

      async playTrack(track: UnifiedTrack, startSeconds: number): Promise<boolean> {
        // castTrack 内部已经做了 toInput 与错误提示，这里不重复一遍。
        const ok = await castTrack(rendererId, track);
        if (!ok) return false;

        /*
         * 从中间开始：设备起播后再定位，避免部分设备不接受带 offset 的 URI。
         *
         * **不能只 seek 一次**。`castTrack` 返回成功只代表设备收下了地址，
         * 此刻它多半还没准备好定位——发过去的 Seek 会被回 Fault 或静默丢弃，
         * 声音就从 0 开始，用户听到的是「投上去从头放」。
         *
         * `resumeAt` 会反复读进度、补发 seek，直到设备真的停在目标附近；
         * 目标本来就接近 0 时它直接返回，不做任何多余往返。
         */
        if (startSeconds > 1) {
          const result = await resumeAt(
            startSeconds,
            {
              position: async () => {
                const state = await api().nowPlaying(rendererId);
                return state.positionSeconds;
              },
              seek: (seconds) => api().seek(rendererId, formatHms(seconds)),
            },
            /*
             * 取消条件。
             *
             * 只认「这台设备真的被摘掉了」，不能只看 `activeIds`——
             * 从妙播切过来时，`miplay.release()` 会先清自己的 `activeIds`，
             * 而 DLNA 的 `activeIds` 在 `castTrack` 里才刚加进去，
             * 这个时序窗口里如果 `castTrack` 还没写回，判断会误报
             * 「已摘掉」，`resumeAt` 第一轮就放弃定位 → 从头播。
             *
             * 加 `player.remote` 一起看：只要这台还在接管里就不算取消。
             */
            {
              cancelled: () =>
                !activeIds.value.includes(rendererId) &&
                !(player.remote?.targets.includes(rendererId) ?? false),
            },
          );
          if (!result.ok) {
            /*
             * 没对上进度不是致命错误：歌已经在放了，只是从头。
             * 提示一句让用户知道为什么听到的是开头，而不是假装续播成功。
             */
            console.warn(
              `[dlna] 续播定位未确认（${result.tries} 轮，目标 ${Math.floor(startSeconds)}s，实际 ${result.position ?? '未知'}）`,
            );
          }
          // 让卡片和底栏立刻反映定位后的进度，而不是等下一轮轮询。
          await refresh(rendererId);
        }
        return true;
      },

      async pause(): Promise<void> {
        /*
         * **先看设备当前是什么状态，别盲发 `Pause`。**
         *
         * AVTransport 只在 `PLAYING` / `PAUSED_PLAYBACK` / `TRANSITIONING`
         * 这些状态上允许 `Pause`。冷启动直接投送时，设备刚收下 URI、
         * 还在起播过程中，很可能已经走到 `STOPPED`（或者某些机型在
         * `TRANSITIONING` 上也不接受），这时发 `Pause` 会回 501：
         *
         *   UPnP 错误 501（Transition to PAUSE not allowed;
         *   allowed=Play,Pause,Stop,Seek,Next,Previous）
         *
         * 用户看到的是一串红色报错，而他要的「暂停」这个结果其实早就
         * 成立了——设备本来就没在放。
         *
         * 所以先读一次状态：已经停了就什么都不做，直接算成功。
         */
        const state = nowPlaying.value[rendererId]?.state;
        if (state === 'STOPPED' || state === 'NO_MEDIA_PRESENT') return;

        try {
          await api().pause(rendererId);
        } catch (cause) {
          /*
           * 竞态兜底：读状态到发 Pause 之间设备可能刚好停了，
           * 那也会回 501。这种情况下错误对用户没有意义——他要的
           * 结果（不在放）已经达成，不该弹提示。
           */
          const message = cause instanceof Error ? cause.message : String(cause);
          if (message.includes('501')) return;
          toast.error(describe(cause));
        }
      },

      /**
       * 让设备继续播放。
       *
       * ## 为什么不能只发 `Play`
       *
       * AVTransport 的 `Play` 在 `PAUSED_PLAYBACK` 上应该恢复播放，
       * 但实测那台 Redmi 电视**不认**——发了它还是停着。
       * 部分设备在暂停后还会把传输状态掉到 `STOPPED`，
       * 那时 `Play` 直接回 Fault（没有「当前播放位置」可恢复）。
       *
       * ## 回退策略
       *
       * 发 `Play` → 等一下 → 读状态。如果还在暂停/停止，
       * 就**重新投一次**（`castTrack` + 定位到上次进度）。
       *
       * 重投是破坏性的（会 `SetAVTransportURI` 打断当前播放），
       * 所以只在「Play 确实没生效」时才做，不能无条件重投。
       *
       * 这条路径只在 `resume()` 被显式调用时走——用户在控制条上按
       * 播放，或者追加设备后让老设备跟上。正常播放中不会被触发。
       */
      async resume(): Promise<void> {
        const before = nowPlaying.value[rendererId];
        const resumeFrom = before?.positionSeconds ?? 0;

        try {
          await api().play(rendererId);
        } catch {
          // `Play` 被拒（多半是 STOPPED）：直接走下面的重投。
        }

        /*
         * 等设备响应再判断。
         *
         * 300ms 是实测的最小可靠值：更短的话设备还没来得及更新
         * `TransportState`，读到的是旧的暂停态，会误判成「没生效」
         * 而白白重投一次。
         */
        await new Promise((resolve) => { window.setTimeout(resolve, 300); });

        let state: DlnaNowPlaying | null = null;
        try {
          state = await api().nowPlaying(rendererId);
        } catch {
          state = null;
        }

        const playingNow =
          state?.state === 'PLAYING' ||
          (state !== null && state.positionSeconds > resumeFrom + 0.5);

        if (playingNow) {
          if (state) {
            nowPlaying.value[rendererId] = inferPlayback(rendererId, state);
          }
          return;
        }

        /*
         * `Play` 没生效：重新投一次。
         *
         * 用 `player.current` 而不是缓存——用户可能已经切歌了，
         * 重投的必须是**当前**这首。
         */
        const track = player.current;
        if (!track) return;
        console.warn(
          `[dlna] Play 未生效（状态 ${state?.state ?? '未知'}），重投 ${resumeFrom.toFixed(1)}s`,
        );
        await castTrack(rendererId, track);
        if (resumeFrom > 1) {
          await api()
            .seek(rendererId, formatHms(resumeFrom))
            .catch(() => { /* 设备不接受定位：从头放总比不响好 */ });
        }
        await refresh(rendererId);
      },

      async seek(seconds: number): Promise<void> {
        await seekOn(rendererId, seconds);
      },

      status(): RemoteStatus | null {
        const state = nowPlaying.value[rendererId];
        if (!state) return null;
        /*
         * 时长优先用「设备报过的最长值」，其次用本地曲目的时长。
         *
         * 设备播完后常把 `TrackDuration` 归零，直接读它会让进度条变成 0/0，
         * 界面看起来像「这首没在放」——而用户要的正是「放完了、该下一首」。
         */
        return {
          playing: state.state === 'PLAYING',
          position: state.positionSeconds,
          duration: book.durationOf(rendererId, state.durationSeconds),
          hasMedia: state.hasMedia,
          state: state.state,
        };
      },

      /**
       * 读一次最新状态。
       *
       * store 自己已经在轮询（1.5 秒一次，卡片要用），所以这里
       * **不再发请求**，直接把那份数据交出去。两边各发一次的话，
       * 同一台设备每秒会被问两遍，电视的 SOAP 处理很吃力。
       */
      async refresh(): Promise<boolean> {
        const state = nowPlaying.value[rendererId];
        return state !== undefined;
      },

      /**
       * 设备已经把这一个放完了。
       *
       * 判定不再依赖「设备此刻报 STOPPED 且进度等于时长」——播完以后设备上报的
       * 进度和时长经常一起归零（甚至 `NrTracks` 变 0），照那种条件永远判不出来，
       * 界面就卡在最后一首上：既不会自动切歌，按播放也拉不回来。
       * 真正的依据是轮询累积出来的证据，见 `lan/evidence.ts`。
       */
      get stopped(): boolean {
        const state = nowPlaying.value[rendererId];
        if (!state) return false;
        return book.ended(rendererId, {
          state: state.state,
          positionSeconds: state.positionSeconds,
          durationSeconds: state.durationSeconds,
          errored: state.transportStatus === 'ERROR_OCCURRED',
        });
      },

      async setVolume(level: number): Promise<void> {
        await setVolume(rendererId, level);
      },

      async setMuted(mute: boolean): Promise<void> {
        await setMute(rendererId, mute);
      },

      get volume(): number | null {
        return volumes.value[rendererId]?.volume ?? null;
      },

      /**
       * 还在投放集合里吗。
       *
       * 被 `dropRenderer` 摘掉、或用户单独退出这台之后返回 false，
       * 多设备输出据此把它排除出「还有人在放」的判断。
       */
      get alive(): boolean {
        return activeIds.value.includes(rendererId);
      },

      /**
       * 设备断开（轮询连续失败被摘掉），不是正常播完。
       *
       * DLNA 的 `stopped` 在无状态时返回 `false`，所以不会像 MiPlay
       * 那样无限切歌；但设备已经没了，播放器既不切歌也不退出，
       * 就卡在最后一帧上。这个信号让它彻底退出投放。
       */
      get lost(): boolean {
        return lostIds.value.has(rendererId);
      },

      get muted(): boolean {
        return volumes.value[rendererId]?.mute === true;
      },

      async release(): Promise<void> {
        if (released) return;
        released = true;
        /*
         * 只把自己从投放集合里摘掉，不动别的设备。
         *
         * 多设备投放时 `fanout.release()` 会逐台调这里；如果每次都
         * `stopPolling()` + 清空 `activeIds`，第一台就把整组拆了，
         * 剩下几台的停止指令也不会再发出去。
         */
        activeIds.value = activeIds.value.filter((id) => id !== rendererId);
        if (activeIds.value.length === 0) {
          stopPolling();
          castingTracks.value = {};
          lastRoutes.value = {};
        }
        delete castingTracks.value[rendererId];
        delete lastRoutes.value[rendererId];
        book.forget(rendererId);
        lastPosition.delete(rendererId);
        // 清掉这台的状态缓存，避免下次再投同一台时界面闪一下旧值。
        delete nowPlaying.value[rendererId];
        try {
          await api().stop(rendererId);
        } catch {
          // 设备可能已经掉线，停投放这件事本身仍然算完成。
        }
      },
    };
  }

  /* ---------------- 音量 ---------------- */

  function applyDeviceVolume(rendererId: string, next: DlnaVolume): void {
    /*
     * 逐键赋值，不要整体替换。
     *
     * `refresh` 里对多台设备是并发的（投送多台时 `Promise.all`，
     * 轮询也是并发 tick），整体替换是读-改-写，会互相覆盖。
     */
    volumes.value[rendererId] = next;
  }

  /**
   * 这次读数里真的有音量吗？
   *
   * `DlnaVolume` 用 `volume: null` 表示「没读到」。主进程的 `dlna:get-volume`
   * 现在**不抛错**了——设备不在列表里、或者不接受 GetVolume，都会返回
   * `{ volume: null, mute: null }`。
   *
   * 这个判据必须显式写出来，不能用 `if (volume)`：
   * 那个对象永远是真值，`{ volume: null }` 也会通过检查，把界面上原本
   * 有效的音量覆盖成空值，卡片从数字变成「-」。
   */
  function hasVolume(v: DlnaVolume | null | undefined): v is DlnaVolume {
    return !!v && v.volume !== null;
  }

  async function readVolume(rendererId: string): Promise<DlnaVolume | null> {
    try {
      const volume = await api().getVolume(rendererId);
      // 读不到（`volume: null`）就返回 null，让调用方知道「没值」而不是「值是空」
      if (!hasVolume(volume)) return null;
      applyDeviceVolume(rendererId, volume);
      return volume;
    } catch {
      return null;
    }
  }

  async function setVolume(rendererId: string, value: number): Promise<void> {
    /*
     * 先乐观更新：拖动时界面立刻跟随手指，不用等一次 IPC 往返。
     * 真正的结果以 IPC 回读为准——设备接受就落地，忽略就回到设备真实值。
     */
    const current = volumes.value[rendererId];
    // 逐键赋值：整体替换在多设备并发时会互相覆盖（见 applyDeviceVolume）。
    volumes.value[rendererId] = { volume: value, mute: current?.mute ?? null };

    try {
      const volume = await api().setVolume(rendererId, value);
      /*
       * 只在真读到回读值时才覆盖乐观更新。
       *
       * 设备把音量夹到自己的上限、或者干脆不回 `CurrentVolume` 时，
       * 回读是 `{ volume: null }`。无条件 apply 会把用户刚拖到的值
       * 抹成「-」，滑杆当场跳回去——正是这个改动之前的表现。
       */
      if (hasVolume(volume)) applyDeviceVolume(rendererId, volume);

      /*
       * 拖音量条要顺手解除静音。
       *
       * 静音和音量是两个独立维度：`SetVolume` 不会自动清掉 `CurrentMute`，
       * 所以静音状态下把滑杆拖到 40，设备仍然是静音的、图标也还是静音图标。
       * 用户的意图很明显是「我要听到声音」，这里替他把静音关掉。
       *
       * 判据用 `mute === true`：读不到时 `mute` 是 `null`，不能当成「在静音」
       * 去多发一次 SetMute。
       */
      if (value > 0 && volume.mute === true) {
        await setMute(rendererId, false);
      }
    } catch (cause) {
      toast.error(describe(cause));
    }
  }

  async function setMute(rendererId: string, mute: boolean): Promise<void> {
    try {
      const volume = await api().setMute(rendererId, mute);
      // 同上：读不到就保留原值，别把有效音量抹掉
      if (hasVolume(volume)) applyDeviceVolume(rendererId, volume);
    } catch (cause) {
      toast.error(describe(cause));
    }
  }

  /**
   * 离开设备页时清理定时器。
   *
   * **正在投放时不能停**。轮询是投放期间唯一的状态来源：
   * 设备自己用遥控器调了音量、或者播完了该切下一首，全靠它发现。
   * 停了之后界面就冻在最后一帧，只有切歌（`castTrack` 里直接
   * `await refresh`）才「突然」同步一次——用户看到的就是
   * 「电视上音量变了，这边不动，切歌才对」。
   *
   * 投放结束时由 `release()` / `dropRenderer()` 自己停表，
   * 所以这里放心跳过。
   */
  function dispose(): void {
    /*
     * 音量轮询只服务「设备卡片上显示的那个数字」，用户不在设备页就看不见，
     * 所以离开页面就该停——它问的是没在投放的设备，和播放无关。
     */
    volumePoller.stop();

    /*
     * 状态轮询则不同：投放期间它是唯一的状态来源。留着。
     */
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
    setEnabled,
    activeId,
    activeIds,
    activeRenderer,
    activeRenderers,
    activeState,
    castingTrack,
    /** 某台设备正在放的那首（卡片必须用它，别用上面那个全局的）。 */
    castingTrackOf,
    castingIds,
    /**
     * 正在投送中的设备 id（点了投放、还在连）。
     *
     * 卡片用它显示「投送中」并禁用按钮。和 `castingIds` 分开：
     * 那个是 `castTrack` 的并发锁，混用会让投放被自己挡掉。
     */
    pendingIds,
    casting,
    isCasting,
    lastRoute,
    /** 某台设备上一次投送走的直连还是代理（卡片必须用它）。 */
    lastRouteOf,
    volumes,
    nowPlaying,
    hasDevices,

    // 发现
    scan,
    ensureScanned,
    addByLocation,

    // 投送
    castCurrent,
    castTrack,
    castStandalone,
    release,
    refresh,

    // 传输
    play,
    pause,
    toggle,
    /** 只切换某一台（单次投送的卡片用，不会波及跟随组）。 */
    toggleFor,
    stop,
    seek,
    /** 只对某一台定位（卡片用）。 */
    seekOn,

    // 音量
    readVolume,
    setVolume,
    setMute,

    // 远端输出：交给 player 接管时用
    outputFor,

    dispose,
  };
});
