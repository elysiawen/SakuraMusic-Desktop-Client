/**
 * 小米妙播设备发现（mDNS）。
 *
 * 协议规范（来自 cozyting 实测）：
 *
 * - 主服务 `_mi-connect._udp.local`：小米音箱/电视广播，SRV 端口 56666 或 5353
 *   TXT 关键字段：`name`（用户自定义设备名）、`apps`（含 `[5]` 表示支持妙播）、
 *   `sec=2`（可能影响认证策略）、`dev`、`idHash`、`model`
 * - 副服务 `_lyra-mdns._udp.local`：部分小米设备只广播这个
 * - 控制通道端口固定 TCP 8899
 *
 * 和现有 Cast 的 mDNS 区别：Cast 只扫一个服务，妙播要两个；同一台电视可能同时
 * 广播两条，要按「有 apps=[5] / _mi-connect / 有明确 name」优先级合并。
 */

import { scanMdnsService, watchMdnsService, type MdnsService, type MdnsWatcher } from '../cast/mdns.js';
import { scanCastPorts } from '../cast/portScan.js';

const SERVICE_MI_CONNECT = '_mi-connect._udp.local';
const SERVICE_LYRA = '_lyra-mdns._udp.local';

/** 妙播固定控制端口（8899）。 */
export const CONTROL_PORT = 8899;

/** 一台小米妙播设备。 */
export interface MiPlaySpeaker {
  /** 实例全名，例如 `客厅的电视._mi-connect._udp.local`。 */
  instance: string;
  /** 用户自定义设备名（TXT `name` 字段优先，退化成 instance）。 */
  name: string;
  /** 主机名前缀作为型号提示（如 `LX06`、`L17A`）。 */
  model: string;
  /** 设备稳定 IP（mDNS A 记录解析结果）。 */
  host: string;
  /** SRV 宣告的服务端口（注意不是控制端口，控制端口永远 8899）。 */
  srvPort: number;
  /** 来自哪个 mDNS 服务。 */
  serviceType: 'mi-connect' | 'lyra';
  /** 是否声明了 MiPlay 应用 `apps=[5]`。 */
  advertisesMiPlay: boolean;
  /** 原始 TXT 字段，供上层调试（sec、idHash 等可能影响认证策略）。 */
  txt: Record<string, string>;
}

/** 两个服务的原始扫描结果 → Speaker 列表，同一 IP 多条记录按优先级合并。 */
function toSpeaker(service: MdnsService, serviceType: 'mi-connect' | 'lyra'): MiPlaySpeaker {
  const instance = service.instance;
  const name = service.txt.name?.trim() || instance.replace(/\.(?:_mi-connect|_lyra-mdns)\._udp\.local$/i, '');
  // 型号：优先 TXT model，否则主机名前缀（LX06.local / L17A-1915.local → LX06 / L17A-1915）
  const model = service.txt.model || service.host.split('.')[0] || '';
  const apps = service.txt.apps || '';
  return {
    instance,
    name,
    model,
    host: service.address,
    srvPort: service.port,
    serviceType,
    advertisesMiPlay: apps.includes('5'),
    txt: service.txt,
  };
}

/** 同一 IP 两条记录的优先级：advertisesMiPlay > mi-connect > 有明确 name。 */
function speakerRank(s: MiPlaySpeaker): number {
  return (
    (s.advertisesMiPlay ? 4 : 0) +
    (s.serviceType === 'mi-connect' ? 2 : 0) +
    (s.txt.name && s.txt.name.trim() !== '' ? 1 : 0)
  );
}

/**
 * 一轮扫描（给「点一下扫描」用）。
 *
 * 两个服务并行扫——都在同一个 5353 端口，没有额外开销。
 * 2.5 秒窗口足够让大多数设备应答，有的设备会随机延迟到 2 秒左右。
 */
export interface MiPlayScanResult {
  speakers: MiPlaySpeaker[];
  /** 空串表示正常；非空是 mDNS 端口被占用等硬错误。 */
  error: string;
}

export async function scanMiPlayServices(timeoutMs = 2500): Promise<MiPlayScanResult> {
  // mDNS + 8899 端口扫描并行。
  // 端口扫描作为兜底——实测小米电视不一定广播 _mi-connect，
  // 但 8899 端口肯定是开的。两路都拿到之后按 host 合并。
  const [mi, lyra, portFoundIps] = await Promise.all([
    scanMdnsService(SERVICE_MI_CONNECT, timeoutMs),
    scanMdnsService(SERVICE_LYRA, timeoutMs),
    scanCastPorts({ port: CONTROL_PORT, timeoutMs: 5000, concurrency: 128 }),
  ]);

  const error = mi.error || lyra.error;

  const byHost = new Map<string, MiPlaySpeaker>();
  const mergeFromMdns = (svc: MdnsService, serviceType: 'mi-connect' | 'lyra'): void => {
    const s = toSpeaker(svc, serviceType);
    const existing = byHost.get(s.host);
    if (!existing || speakerRank(s) > speakerRank(existing)) byHost.set(s.host, s);
  };
  for (const svc of mi.services) mergeFromMdns(svc, 'mi-connect');
  for (const svc of lyra.services) mergeFromMdns(svc, 'lyra');

  // 端口扫描兜底：扫到 8899 的 IP，如果 mDNS 没覆盖就补一条 speaker。
  for (const host of portFoundIps) {
    if (byHost.has(host)) continue; // mDNS 已经覆盖了
    byHost.set(host, {
      instance: host,
      name: host, // 没有 mDNS TXT 就只能显示 IP
      /*
       * 空串 = **不知道型号**，不要填 'MiPlay'。
       *
       * 'MiPlay' 是**协议名**，不是硬件型号。填在这里会让卡片副标题
       * 显示成「MiPlay · 192.168.50.146」，用户看不出是什么设备。
       *
       * 真正的型号要投送后发 `GET_DEVICE_INFO(0x001e)` 才知道
       * （`model` 字段，电视实测回 "Android TV"）。
       */
      model: '',
      host,
      srvPort: CONTROL_PORT,
      serviceType: 'mi-connect',
      advertisesMiPlay: true, // 8899 开了 = 肯定支持妙播
      txt: {},
    });
  }

  // 两种来源都展示：mDNS 有 apps=[5] 的，或者端口扫描扫到 8899 的。
  const speakers = [...byHost.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

  return { speakers, error };
}

/**
 * 持续监听两个服务。
 *
 * 每收到一条记录都调用 `onSpeaker`，同 host 多次回调是正常的（设备会周期广播）。
 */
export function watchMiPlayServices(
  onSpeaker: (speaker: MiPlaySpeaker) => void,
  onError?: (error: Error) => void,
): MdnsWatcher {
  const cache = new Map<string, MiPlaySpeaker>();

  const process = (service: MdnsService, serviceType: 'mi-connect' | 'lyra'): void => {
    const s = toSpeaker(service, serviceType);
    if (!s.advertisesMiPlay) return; // 不支持妙播的忽略
    const existing = cache.get(s.host);
    if (!existing || speakerRank(s) > speakerRank(existing)) {
      cache.set(s.host, s);
      onSpeaker(s);
    }
  };

  const watcher1 = watchMdnsService(
    { service: SERVICE_MI_CONNECT },
    (svc) => process(svc, 'mi-connect'),
    onError,
  );
  const watcher2 = watchMdnsService(
    { service: SERVICE_LYRA },
    (svc) => process(svc, 'lyra'),
    onError,
  );

  return {
    stop(): void {
      watcher1.stop();
      watcher2.stop();
      cache.clear();
    },
  };
}
