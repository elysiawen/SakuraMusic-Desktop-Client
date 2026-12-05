import dgram from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { pickTagTrimmed } from './xml';

/**
 * SSDP 发现。
 *
 * 只在**局域网**里有意义：`239.255.255.250` 是本地链路组播地址，不会跨路由、更不会跨公网。
 * 所以这段代码只能在客户端跑（桌面 / 安卓），放在 VPS 上的网关里是发现不到任何东西的。
 *
 * 只搜 `MediaRenderer:1`：我们要的是「能把音频播出来的设备」。用 `ssdp:all` 会把路由器、
 * 打印机、NAS 媒体服务器一起捞进来——实测过，路由器会响应 rootdevice 但没有 AVTransport，
 * 混在列表里纯属噪音。
 */

const SSDP_ADDRESS = '239.255.255.250';
const SSDP_PORT = 1900;
const MEDIA_RENDERER = 'urn:schemas-upnp-org:device:MediaRenderer:1';

/** 一次扫描的默认等待窗口。局域网设备通常几十毫秒内就回，3 秒足够覆盖慢的。 */
const DEFAULT_SEARCH_MS = 3000;

export interface SsdpHit {
  /** 设备描述文档地址，后续所有信息都从这里来。 */
  location: string;
  /** 应答方 IP，用于拼 controlURL 与给用户看。 */
  address: string;
  /** 设备自己报的 USN，作为稳定身份（同一设备换 IP 也不变）。 */
  usn: string;
  /** 设备报的 SERVER 头，能看出厂商与 UPnP 版本。 */
  server: string;
}

function buildSearchRequest(st: string, mxSeconds: number): Buffer {
  return Buffer.from(
    'M-SEARCH * HTTP/1.1\r\n' +
      `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}\r\n` +
      'MAN: "ssdp:discover"\r\n' +
      `MX: ${mxSeconds}\r\n` +
      `ST: ${st}\r\n` +
      '\r\n',
    'latin1',
  );
}

function headerValue(text: string, name: string): string {
  const pattern = new RegExp(`^${name}:\\s*(.+)$`, 'im');
  return pattern.exec(text)?.[1]?.trim() ?? '';
}

/**
 * 发一轮 M-SEARCH 并收集应答。
 *
 * 广播 + 组播**两个目标都发**：多数设备只听组播，但少数（尤其老旧电视）只认
 * `255.255.255.255` 广播。实测那台 Redmi 电视两种都回，但这不是普遍规律。
 */
export function searchRenderers(
  timeoutMs = DEFAULT_SEARCH_MS,
): Promise<SsdpHit[]> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const hits = new Map<string, SsdpHit>();
    let settled = false;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      try {
        socket.close();
      } catch {
        // 已经关了，忽略。
      }
      resolve([...hits.values()]);
    };

    socket.on('message', (buffer, rinfo) => {
      const text = buffer.toString('latin1');
      // 只看 M-SEARCH 的应答（HTTP/1.1 200 OK），NOTIFY 通告走另一条路径。
      if (!/^HTTP\/1\.1\s+200/i.test(text)) return;

      const location = headerValue(text, 'LOCATION');
      if (!location) return;

      const usn = headerValue(text, 'USN');
      const st = headerValue(text, 'ST');
      // 有的设备对 MediaRenderer 的搜索会顺带回 rootdevice / 各 service，
      // 只要它确实是个 MediaRenderer 就收下；其余丢弃。
      if (st && !st.toLowerCase().includes('mediarenderer') && !usn.toLowerCase().includes('mediarenderer')) {
        return;
      }

      const key = usn || location;
      if (hits.has(key)) return;

      hits.set(key, {
        location,
        address: rinfo.address,
        usn: usn || `location:${location}`,
        server: headerValue(text, 'SERVER'),
      });
    });

    socket.on('error', () => finish());

    socket.bind(() => {
      try {
        socket.setBroadcast(true);
      } catch {
        // 某些平台不允许，忽略——组播那条路仍然有效。
      }
      const packet = buildSearchRequest(MEDIA_RENDERER, Math.max(1, Math.ceil(timeoutMs / 1000)));
      const send = (target: string): void => {
        socket.send(packet, 0, packet.length, SSDP_PORT, target, () => {
          // 单个目标发失败不影响另一个，静默继续。
        });
      };
      send(SSDP_ADDRESS);
      send('255.255.255.255');
    });

    setTimeout(finish, timeoutMs);
  });
}

/**
 * 长期监听 NOTIFY 通告。
 *
 * 与主动搜索互补：搜索是「打开面板时问一次」，这个是「谁上线了立刻知道」。
 * 电视这类设备会周期性地发 `ssdp:alive`（实测 20 秒收到 92 条），
 * 但**不保证**每个设备都发——所以不能只靠它，必须和搜索配合。
 */
export interface NotifyWatcher {
  stop: () => void;
}

export function watchAnnouncements(
  onAlive: (hit: SsdpHit) => void,
  onByeBye: (usn: string) => void,
): NotifyWatcher {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  let closed = false;

  socket.on('message', (buffer, rinfo) => {
    const text = buffer.toString('latin1');
    if (!/^NOTIFY\s+\*\s+HTTP\/1\.1/i.test(text)) return;

    const nt = headerValue(text, 'NT');
    const nts = headerValue(text, 'NTS');
    const usn = headerValue(text, 'USN');
    const location = headerValue(text, 'LOCATION');

    if (!nt.toLowerCase().includes('mediarenderer')) return;

    if (nts.toLowerCase() === 'ssdp:alive' && location) {
      onAlive({
        location,
        address: rinfo.address,
        usn: usn || `location:${location}`,
        server: headerValue(text, 'SERVER'),
      });
    } else if (nts.toLowerCase() === 'ssdp:byebye' && usn) {
      onByeBye(usn);
    }
  });

  socket.on('error', () => {
    // 监听失败不该影响主流程（搜索仍然可用）。
  });

  socket.bind(SSDP_PORT, () => {
    try {
      socket.addMembership(SSDP_ADDRESS);
    } catch {
      // 加入组播失败（多网卡 / 权限）：socket 仍在，只是收不到通告。
    }
  });

  return {
    stop: (): void => {
      if (closed) return;
      closed = true;
      try {
        socket.close();
      } catch {
        // 已关闭。
      }
    },
  };
}

/**
 * 取本机所有可用于局域网通信的 IPv4 地址。
 *
 * 用来给用户提示「当前在哪个网段」，也用于判断渲染器是否同网段
 * （跨网段时 SSDP 发现不到，但手填 IP 仍可能可用）。
 */
export function localIPv4Addresses(): Array<{ address: string; iface: string; netmask: string }> {
  const out: Array<{ address: string; iface: string; netmask: string }> = [];
  for (const [iface, list] of Object.entries(networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      out.push({ address: item.address, iface, netmask: item.netmask });
    }
  }
  return out;
}

/** 从 device description 里取 friendlyName（发现列表要显示的名字）。 */
export function friendlyNameOf(descriptionXml: string): string {
  return pickTagTrimmed(descriptionXml, 'friendlyName') ?? '';
}
