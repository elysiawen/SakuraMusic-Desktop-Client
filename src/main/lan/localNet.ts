import { networkInterfaces } from 'node:os';

/**
 * 局域网相关的公共工具。
 *
 * 两个协议各自有一份一模一样的实现（SSDP 侧和 mDNS 侧），改一处忘另一处
 * 会让「本机地址」提示在两个协议下显示不同的网段。放这里统一。
 */

export interface LocalIPv4 {
  address: string;
  iface: string;
  netmask: string;
}

/**
 * 取本机所有可用于局域网通信的 IPv4 地址。
 *
 * 用来给用户提示「当前在哪个网段」，也用于判断设备是否同网段
 * （跨网段时组播发现不到，但手填 IP 仍可能可用）。
 *
 * 排除 `internal`：回环地址对局域网投放没有意义，显示出来只会误导。
 */
export function localIPv4Addresses(): LocalIPv4[] {
  const out: LocalIPv4[] = [];
  for (const [iface, list] of Object.entries(networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      out.push({ address: item.address, iface, netmask: item.netmask });
    }
  }
  return out;
}
