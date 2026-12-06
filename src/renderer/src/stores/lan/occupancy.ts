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
