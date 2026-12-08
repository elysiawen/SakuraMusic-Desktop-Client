import net from 'node:net';
import { localIPv4Addresses } from './localNet';

/**
 * 端口扫描发现：给不广播 mDNS 的 Cast 设备兜底。
 *
 * 为什么需要它：实测那台小米电视（Android TV，带 Cast 接收器）
 * **完全不广播 `_googlecast._tcp.local`**，只广播 AirPlay / RAOP：
 *
 *   _airplay._tcp.local  SRV port=47000 target=xiaomi-xxx.local
 *   _raop._tcp.local     SRV port=47000 target=xiaomi-xxx.local
 *   （没有任何 _googlecast 记录）
 *
 * 但它的 8009 端口是通的，CASTV2 握手也完全正常。也就是说：
 * 纯靠 mDNS 的发现方式**永远找不到这台设备**，用户只会看到空列表，
 * 以为局域网里没有可投放的设备——而这台恰恰是能投的。
 *
 * 所以加一条补充路径：mDNS 没找到（或找到的不全）时，扫一遍本网段的
 * 8009。8009 是 Cast 的固定端口，撞上的概率很低，代价也就是几千次
 * 三次握手。
 *
 * 只做「端口是否可连」，不做 TLS 握手：真正的验证交给用户点击投放时的
 * 会话建立——那里失败会给出准确错误，而扫描阶段做 TLS 会让一轮扫描
 * 慢上好几秒（每台都要完整握手）。
 */

/** Cast 的固定控制端口。 */
const CAST_PORT = 8009;

/** Cast 的 HTTP 信息端口（`eureka_info`），用来补设备名。 */
const CAST_HTTP_PORT = 8008;

/** 并发上限：太高会把家用路由器的 ARP 表打满，反而更慢。 */
const DEFAULT_CONCURRENCY = 128;

/** 单个地址的连接超时。局域网内不开的端口通常立刻 RST，这个值只兜住被丢包的情况。 */
const CONNECT_TIMEOUT_MS = 600;

/** 取设备名的超时。拿不到就用 IP 当名字，不值得为它多等。 */
const NAME_TIMEOUT_MS = 1200;

export interface ScanPortOptions {
  port?: number;
  /** 并发数。 */
  concurrency?: number;
  /** 整体超时：到点就返回已找到的，不再等剩下的。 */
  timeoutMs?: number;
  /** 单地址连接超时。 */
  connectTimeoutMs?: number;
  /**
   * 每找到一个可连地址就回调一次，**不等整轮扫完**。
   *
   * 这是「搜到哪个先显示哪个」的关键：/24 网段 254 个地址、并发 128、
   * 单地址 600ms 超时，最坏要 1.2 秒才收工。而大多数设备在前 100ms
   * 内就完成了三次握手——用户不该为几台丢包的地址等满整轮。
   *
   * 回调可能重复（同一地址不会，但调用方自己按 id 去重更安全）。
   */
  onFound?: (host: string) => void;
}

/**
 * 探测一个 TCP 端口是否可连。
 *
 * 用 `net.connect` 而不是发 UDP：Cast 的 8009 是 TCP+TLS，
 * 端口开着就一定能完成三次握手。
 */
function probePort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));

    try {
      socket.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

/**
 * 从本机网卡推出要扫的地址列表。
 *
 * 只扫 `/24`：更大的网段（/16）有六万多个地址，一轮扫完要几十秒，
 * 用户会以为界面卡死了；而家用/小办公室场景里设备基本都在同一个 /24。
 *
 * 跳过本机地址和网络/广播地址：它们不可能是别的设备。
 */
export function addressesInLocalSubnets(): string[] {
  const out = new Set<string>();

  for (const { address, netmask } of localIPv4Addresses()) {
    const ipParts: number[] = address.split('.').map(Number);
    const maskParts: number[] = netmask.split('.').map(Number);
    if (ipParts.length !== 4 || maskParts.length !== 4) continue;
    if (ipParts.some((n: number) => !Number.isFinite(n))) continue;
    if (maskParts.some((n: number) => !Number.isFinite(n))) continue;

    /*
     * **掩码短于 /24 时夹到 /24，而不是跳过。**
     *
     * 下面的枚举本来就只按前三段拼，天然就是 /24 的范围，所以这里
     * 不需要额外处理，直接往下走即可。
     *
     * 之前这里是 `if (prefix < 24) continue;`——注释写的是「夹到 /24」，
     * 代码却是跳过整个网段。后果是 /23（255.255.254.0，办公室网和部分
     * 路由器默认值）或 /16 的网络里 `targets` 为空、端口扫描这条兜底
     * 路径彻底失效——只广播 AirPlay/RAOP 的小米电视永远发现不了。
     */

    // /24 的网段：前三段固定。
    const base = `${ipParts[0]}.${ipParts[1]}.${ipParts[2]}`;
    for (let host = 1; host <= 254; host += 1) {
      const candidate = `${base}.${host}`;
      if (candidate === address) continue; // 本机
      out.add(candidate);
    }
  }

  return [...out];
}

/**
 * 扫一遍本网段的 Cast 端口。
 *
 * 返回**可连的地址**（不含端口），由调用方去建会话。
 */
export async function scanCastPorts(options: ScanPortOptions = {}): Promise<string[]> {
  const port = options.port ?? CAST_PORT;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const connectTimeout = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const targets = addressesInLocalSubnets();

  if (targets.length === 0) return [];

  const found: string[] = [];
  let cursor = 0;
  let stopped = false;

  const deadline =
    options.timeoutMs !== undefined
      ? setTimeout(() => {
          stopped = true;
        }, options.timeoutMs)
      : null;

  /** 一个 worker：从共享游标里不断取下一个地址。 */
  async function worker(): Promise<void> {
    for (;;) {
      if (stopped) return;
      const index = cursor;
      cursor += 1;
      if (index >= targets.length) return;

      const host = targets[index];
      if (await probePort(host, port, connectTimeout)) {
        if (!found.includes(host)) {
          found.push(host);
          /*
           * 立刻上报，不等整轮结束。
           *
           * 放在 `found.includes` 之后：同一地址只报一次。
           * 回调本身出错不能拖垮扫描——用 try 包住，调用方的 bug
           * 不该让整轮发现失败。
           */
          try {
            options.onFound?.(host);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));

  if (deadline) clearTimeout(deadline);
  return found;
}

/* ---------------- 补设备名 ---------------- */

/**
 * 从 `eureka_info` 取设备的显示名。
 *
 * 为什么需要：端口扫描只能给出 IP，界面上显示「192.168.50.35」用户根本
 * 认不出是哪台电视。Cast 设备在 8008 上有个 HTTP 接口能报出名字：
 *
 *   GET http://<ip>:8008/setup/eureka_info?options=detail
 *   → { "name": "客厅电视", "device_info": { "model_name": "..." }, ... }
 *
 * 拿不到就返回 null，调用方退回用 IP 当名字——这只是「更友好」，
 * 不是「能不能用」的前提。
 */
export async function fetchCastName(host: string): Promise<string | null> {
  const url = `http://${host}:${CAST_HTTP_PORT}/setup/eureka_info?options=detail`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NAME_TIMEOUT_MS);

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    const info = (await response.json()) as { name?: unknown };
    return typeof info.name === 'string' && info.name.trim() ? info.name.trim() : null;
  } catch {
    // 设备可能关了这个接口、或版本太老。名字只是锦上添花。
    return null;
  } finally {
    clearTimeout(timer);
  }
}
