/**
 * 局域网设备的**跨协议独占登记**。
 *
 * ## 要解决的问题
 *
 * 一台小米电视同时支持 MiPlay、DLNA、Cast。用户用 MiPlay 投送它的时候，
 * DLNA 那边**不知道**它正被占用，音量轮询照样每秒问一次。后果不是
 * 「多一次无效请求」这么轻：
 *
 *   - MiPlay 的设备同一时间只接受**一个**控制连接（8899），
 *     DLNA 的 SOAP 请求会干扰投送，严重时把会话踢掉；
 *   - DLNA 的设备缓存可能在开关切换时被清空过，每次轮询都在主进程抛
 *     「设备不在列表里，请先扫描」，一秒一条把日志刷满。
 *
 * 规则：**一台设备正被某个协议投送时，其他协议不要再去碰它**——
 * 不读音量、不读状态、不探测。等它空下来（投送结束）再恢复正常。
 *
 * ## 为什么是这个设计
 *
 * 尝试过让每个 store 直接 import 别的 store 去问「你占着它吗」，
 * 三个 store 互相 import 会成环，Pinia 在环里初始化拿到 `undefined`。
 *
 * 现在的做法是**反向登记**：谁在投送，谁自己把 host 报上来；
 * 谁要碰一台设备，先问一句「它现在归别人吗」。
 *
 *   miplay 投送 → setBusy('miplay', ['192.168.50.218'])
 *   dlna 轮询   → isFree('dlna', '192.168.50.218') → false → 跳过
 *
 * 好处：
 *
 *   - **没有依赖环**。本模块不 import 任何 store，纯数据。
 *   - **O(1) 判断**。内部是 `Map<协议, Set<host>>`，不是遍历设备列表。
 *   - **加协议只改两行**。新协议 store 里调一次 `setBusy`，
 *     要碰设备的地方加一次 `isFree` 过滤，本模块一行不用改。
 *   - **自动恢复**。投送结束时 `setBusy(key, [])`，别的协议下一轮
 *     自然就重新碰得到它，不需要额外的「释放」通知。
 *
 * ## 为什么按 host 而不是设备 id
 *
 * 三个协议的设备 id 语义完全不同：MiPlay 用 host，DLNA 用 UDN 拼的 key，
 * Cast 用 TXT 里的 id。host（IP）是它们唯一共有的标识。
 */

/** 一个协议当前的占用：正在投送哪些 host。 */
const busy = new Map<string, Set<string>>();

/**
 * 登记某个协议正在占用哪些设备。
 *
 * 每个协议在自己的 store 里 watch 投送列表，变化时调这个。
 * 传空数组就是「我不占任何设备了」。
 *
 * @param protocol 协议标识，和 registry 里的 `key` 一致（`miplay` / `dlna` / `cast`）
 * @param hosts    正在投送的设备 IP
 */
export function setBusy(protocol: string, hosts: readonly string[]): void {
  if (hosts.length === 0) {
    busy.delete(protocol);
    return;
  }
  busy.set(protocol, new Set(hosts));
}

/**
 * 这台设备现在**没有**被别的协议占用吗？
 *
 * 调用方传自己的协议名，函数会忽略自己登记的那一份——
 * 一个协议当然可以碰自己在投送的设备。
 *
 * @param protocol 调用方的协议标识
 * @param host     要检查的设备 IP
 */
export function isFree(protocol: string, host: string | undefined): boolean {
  if (!host) return true;
  for (const [owner, hosts] of busy) {
    if (owner === protocol) continue;
    if (hosts.has(host)) return false;
  }
  return true;
}

/** 这台设备当前被哪个协议占着（诊断用；没被占返回 `undefined`）。 */
export function busyOwner(host: string | undefined): string | undefined {
  if (!host) return undefined;
  for (const [owner, hosts] of busy) {
    if (hosts.has(host)) return owner;
  }
  return undefined;
}

/** 清空全部登记。协议整体关闭时调用。 */
export function clearBusy(protocol?: string): void {
  if (protocol === undefined) busy.clear();
  else busy.delete(protocol);
}

/**
 * 从任意设备描述里取出 host。
 *
 * 三个协议的字段名不一样，这里都认：
 *   MiPlay / Cast → `host`
 *   DLNA          → `address`
 *   DLNA（手动添加）→ `location`（`http://192.168.50.218:49152/desc.xml`）
 */
export function deviceHost(device: {
  host?: string;
  address?: string;
  location?: string;
}): string | undefined {
  if (device.host) return device.host;
  if (device.address) return device.address;
  if (device.location) {
    try {
      return new URL(device.location).hostname;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ *
 * 接管询问
 * ------------------------------------------------------------------ */

/**
 * 协议标识 → 给用户看的名字。
 *
 * 加新协议时在这里补一行即可，`describeOwner` 会自动用上。
 */
const PROTOCOL_LABELS: Record<string, string> = {
  miplay: '小米妙播',
  dlna: 'DLNA',
  cast: 'Cast',
};

/** 把协议 key 翻成人话。没登记的原样返回。 */
export function protocolLabel(protocol: string | undefined): string {
  if (!protocol) return '';
  return PROTOCOL_LABELS[protocol] ?? protocol;
}

/** 一次接管询问的内容。 */
export interface TakeoverPrompt {
  /** 设备名（给用户看的，不是 IP）。 */
  deviceName: string;
  /** 现在占着这台设备的协议 key。 */
  owner: string;
  /** 现在占着它的协议名（「小米妙播」）。 */
  ownerLabel: string;
  /** 用户想切过去的协议名（「DLNA」）。 */
  targetLabel: string;
}

/**
 * 询问的挂载点。
 *
 * 和 `busy` 一样用**反向注册**：UI 层（`DevicesView`）挂一个真正的
 * 弹窗实现上来，store 只负责发问。这样：
 *
 *   - store 不 import 任何 Vue 组件，也不 import 别的 store（无环）
 *   - 换个 UI 实现（比如以后做成底部横条）只改注册处
 *   - 没有 UI 挂载时（比如单测）自动降级成「直接允许」，不会卡住
 */
type Ask = (prompt: TakeoverPrompt) => Promise<boolean>;

let asker: Ask | null = null;

/**
 * 注册询问实现。传 `null` 注销。
 *
 * 返回一个注销函数，`onBeforeUnmount` 里调它。
 */
export function setTakeoverAsker(fn: Ask | null): () => void {
  asker = fn;
  return () => {
    if (asker === fn) asker = null;
  };
}

/**
 * 投送前的接管检查：这台设备是不是被别的协议占着？
 *
 * @param protocol   发起方协议 key（`miplay` / `dlna` / `cast`）
 * @param host       目标设备的 host
 * @param deviceName 目标设备名，用于文案
 * @returns `true` = 可以继续投送；`false` = 用户取消，调用方应直接返回
 *
 * ## 为什么不直接挡住
 *
 * 一台小米电视同时支持三个协议，用户在 MiPlay 上放着歌，又想用 DLNA
 * 试试音质——这是完全合理的操作。直接拒绝太粗暴，直接抢又会让
 * MiPlay 那边的会话莫名其妙断掉（设备的 8899 只接受一个控制连接，
 * 抢过来之后老会话的 socket 还在，日志里一堆错误）。
 *
 * 所以问一句，用户同意就先把老协议停掉再投。
 *
 * ## 谁负责停老协议
 *
 * **调用方**。这个函数只回答「能不能继续」，不知道各协议怎么退出。
 * 调用方拿到 `true` 之后应该：
 *
 *     await stopOther(owner, host);   // 具体实现各协议自己提供
 *     继续投送
 */
export async function confirmTakeover(
  protocol: string,
  host: string | undefined,
  deviceName: string,
): Promise<boolean> {
  if (!host) return true;

  const owner = busyOwner(host);
  // 没人占，或者占的就是自己 → 直接放行，不打扰用户
  if (!owner || owner === protocol) return true;

  const prompt: TakeoverPrompt = {
    deviceName: deviceName || host,
    owner,
    ownerLabel: protocolLabel(owner),
    targetLabel: protocolLabel(protocol),
  };

  /*
   * 没有 UI 挂载时放行。
   *
   * 宁可让投送成功（用户能看到结果），也不要因为弹窗没挂上就
   * 静默失败——那是最难查的一类问题。
   */
  if (!asker) return true;

  try {
    return await asker(prompt);
  } catch {
    // 弹窗自身出错也不能挡住投送
    return true;
  }
}

/**
 * 停掉占用某台设备的其他协议。
 *
 * 各协议 store 自己注册一个「按 host 退出」的实现。
 *
 * 为什么按 host 而不是设备 id：三个协议的 id 语义完全不同
 * （MiPlay 用 host、DLNA 用 UDN、Cast 用 TXT id），host 是唯一共有的。
 *
 * 为什么让各协议自己注册：`occupancy` 不能 import 它们（会成环），
 * 而「怎么退出一台设备」本来就是各协议自己的知识。
 */
type Stopper = (host: string) => Promise<void>;

const stoppers = new Map<string, Stopper>();

/**
 * 注册某个协议的「按 host 退出」实现。
 *
 * 返回注销函数。
 */
export function registerStopper(protocol: string, fn: Stopper): () => void {
  stoppers.set(protocol, fn);
  return () => {
    if (stoppers.get(protocol) === fn) stoppers.delete(protocol);
  };
}

/**
 * 让占着这台设备的协议退出。
 *
 * 找不到对应实现时静默跳过——那种情况多半是该协议还没注册，
 * 或者它其实没在投（`busy` 是过期的）。
 */
export async function stopOwner(host: string, owner: string): Promise<void> {
  const fn = stoppers.get(owner);
  if (!fn) return;
  try {
    await fn(host);
  } catch {
    // 老协议退出失败不该挡住新的投送：用户已经明确要切过去了，
    // 而失败的那台多半已经掉线，会话会在轮询里自己清掉。
  }
}
