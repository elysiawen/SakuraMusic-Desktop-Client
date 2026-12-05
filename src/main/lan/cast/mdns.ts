import dgram from 'node:dgram';

/**
 * mDNS 发现（RFC 6762），只做 Cast / AirPlay 需要的那一小部分。
 *
 * 和 DLNA 的 SSDP 区别很大，所以单独一份而不是复用：
 *
 * - SSDP 是 HTTP-over-UDP，文本报文，发到 `239.255.255.250:1900`；
 * - mDNS 是二进制 DNS 报文，发到 `224.0.0.251:5353`，还要解析 PTR/SRV/TXT/A
 *   四层记录才能拼出一台设备（服务名 → 实例名 → 端口+主机名 → IP）。
 *
 * 这里不引第三方库：需要的记录类型只有四种，自己解析比拉一个依赖更可控，
 * 也避免 mDNS 库常带的「把整个局域网服务都缓存住」的副作用。
 */

const MDNS_ADDRESS = '224.0.0.251';
const MDNS_PORT = 5353;

/* ---------------- DNS 报文解析 ---------------- */

/** 一条资源记录。 */
interface DnsRecord {
  name: string;
  type: number;
  data: Buffer;
  /** 解出来的字符串（PTR/SRV/TXT 用）。 */
  text?: string;
  /** SRV 的端口。 */
  port?: number;
  /** SRV 指向的目标主机名。 */
  target?: string;
  /** A 记录解出的 IPv4。 */
  address?: string;
  /** TXT 的键值对。 */
  kv?: Record<string, string>;
}

const TYPE_A = 1;
const TYPE_PTR = 12;
const TYPE_TXT = 16;
const TYPE_SRV = 33;

/**
 * 读一个 DNS 名称。
 *
 * 名称可能用「压缩指针」指向报文里别处（高两位 11），要能跳转。
 * 返回读到的名字和「本次消耗的字节数」——指针跳转不消耗原始位置的字节。
 */
function readName(buffer: Buffer, offset: number): { name: string; next: number } {
  const labels: string[] = [];
  let pos = offset;
  let jumped = false;
  let consumed = 0;
  // 压缩指针可能成环，限制跳转次数避免死循环。
  let hops = 0;

  while (pos < buffer.length && hops < 32) {
    const len = buffer[pos];

    if (len === 0) {
      pos += 1;
      if (!jumped) consumed = pos - offset;
      return { name: labels.join('.'), next: jumped ? consumed + offset : pos };
    }

    // 压缩指针：高两位 11，低 14 位是偏移。
    if ((len & 0xc0) === 0xc0) {
      const pointer = ((len & 0x3f) << 8) | buffer[pos + 1];
      if (!jumped) consumed = pos + 2 - offset;
      pos = pointer;
      jumped = true;
      hops += 1;
      continue;
    }

    const start = pos + 1;
    const end = start + len;
    if (end > buffer.length) break;
    labels.push(buffer.subarray(start, end).toString('utf8'));
    pos = end;
    hops += 1;
  }

  return { name: labels.join('.'), next: offset + (consumed || pos - offset) };
}

/** 解析 TXT 记录：每段是 `key=value`。 */
function parseTxt(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let pos = 0;
  while (pos < data.length) {
    const len = data[pos];
    pos += 1;
    if (len === 0 || pos + len > data.length) break;
    const entry = data.subarray(pos, pos + len).toString('utf8');
    pos += len;
    const eq = entry.indexOf('=');
    if (eq > 0) out[entry.slice(0, eq)] = entry.slice(eq + 1);
    else out[entry] = '';
  }
  return out;
}

/** 把整个报文解成记录列表。只关心应答段（an）。 */
export function parseMdnsPacket(buffer: Buffer): DnsRecord[] {
  if (buffer.length < 12) return [];

  const qdCount = buffer.readUInt16BE(4);
  const anCount = buffer.readUInt16BE(6);
  const records: DnsRecord[] = [];

  let offset = 12;
  // 跳过问题段。
  for (let i = 0; i < qdCount; i++) {
    const { next } = readName(buffer, offset);
    offset = next + 4;
    if (offset > buffer.length) return records;
  }

  for (let i = 0; i < anCount; i++) {
    if (offset + 10 > buffer.length) break;
    const { name, next } = readName(buffer, offset);
    offset = next;
    if (offset + 10 > buffer.length) break;

    const type = buffer.readUInt16BE(offset);
    const rdLength = buffer.readUInt16BE(offset + 8);
    offset += 10;

    if (offset + rdLength > buffer.length) break;
    const data = buffer.subarray(offset, offset + rdLength);
    offset += rdLength;

    const record: DnsRecord = { name, type, data };

    if (type === TYPE_PTR) {
      record.text = readName(buffer, offset - rdLength).name;
    } else if (type === TYPE_SRV && rdLength >= 6) {
      record.port = data.readUInt16BE(4);
      record.target = readName(buffer, offset - rdLength + 6).name;
    } else if (type === TYPE_TXT) {
      record.kv = parseTxt(data);
    } else if (type === TYPE_A && rdLength === 4) {
      record.address = `${data[0]}.${data[1]}.${data[2]}.${data[3]}`;
    }

    records.push(record);
  }

  return records;
}

/* ---------------- 查询构造 ---------------- */

/** 拼一个 PTR 查询报文。 */
export function buildMdnsQuery(service: string): Buffer {
  const parts = service.split('.').filter(Boolean);
  const labels: Buffer[] = [];
  for (const part of parts) {
    const bytes = Buffer.from(part, 'utf8');
    labels.push(Buffer.from([bytes.length]), bytes);
  }
  labels.push(Buffer.from([0]));
  const qname = Buffer.concat(labels);

  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // ID 固定 0
  header.writeUInt16BE(0, 2); // 标准查询
  header.writeUInt16BE(1, 4); // QDCOUNT
  header.writeUInt16BE(0, 6);

  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(TYPE_PTR, 0);
  tail.writeUInt16BE(1, 2); // IN

  return Buffer.concat([header, qname, tail]);
}

/* ---------------- 发现 ---------------- */

/** 一台通过 mDNS 找到的设备。 */
export interface MdnsService {
  /** 实例名，例如「客厅的电视」。 */
  instance: string;
  /** 主机名，例如 `abc123.local`。 */
  host: string;
  /** 服务端口。 */
  port: number;
  /** 解析到的 IPv4 地址。 */
  address: string;
  /** TXT 记录（Cast 用它带 id / fn / md）。 */
  txt: Record<string, string>;
}

export interface MdnsWatchOptions {
  /** 服务类型，例如 `_googlecast._tcp.local`。 */
  service: string;
  /** 单个设备在这么久没再出现就从列表里移除。 */
  staleMs?: number;
}

/**
 * 持续监听某个 mDNS 服务。
 *
 * 返回一个可停止的句柄，`onService` 在每次发现/更新时调用。
 * 关掉时务必 `stop()`：5353 是共享端口，留着 socket 会一直收全网广播。
 */
export interface MdnsWatcher {
  stop(): void;
}

export function watchMdnsService(
  options: MdnsWatchOptions,
  onService: (service: MdnsService) => void,
  /** 监听失败时回调（端口被占用等）。不传则静默失败。 */
  onError?: (error: Error) => void,
): MdnsWatcher {
  const { service } = options;
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  /** 实例名 → 半成品（SRV/TXT/A 可能分批到）。 */
  const partial = new Map<string, Partial<MdnsService>>();
  /** 主机名 → IP，SRV 解析时可能还没收到 A 记录。 */
  const hosts = new Map<string, string>();
  /** 已经上报过的完整设备，避免重复回调。 */
  const reported = new Set<string>();

  let closed = false;

  const flush = (): void => {
    for (const [instance, entry] of partial) {
      if (!entry.port || !entry.host) continue;
      const address = entry.address ?? hosts.get(entry.host);
      if (!address) continue;

      const key = `${instance}@${address}:${entry.port}`;
      if (reported.has(key)) continue;
      reported.add(key);

      onService({
        instance,
        host: entry.host,
        port: entry.port,
        address,
        txt: entry.txt ?? {},
      });
    }
  };

  socket.on('message', (message) => {
    if (closed) return;
    let records: DnsRecord[];
    try {
      records = parseMdnsPacket(message);
    } catch {
      // 半截报文/畸形包直接忽略，不要让一个坏包把监听搞崩。
      return;
    }

    let touched = false;

    /*
     * 服务名归一成小写并带前导点，用于后缀匹配。
     *
     * DNS 名字大小写不敏感（RFC 4343），设备偶尔会用不同大小写回同一个服务名，
     * 直接 `===` 会漏。
     */
    const suffix = `.${service.toLowerCase()}`;
    /** 这条记录的名字是不是属于我们要的那个服务。 */
    const belongs = (name: string): boolean => name.toLowerCase().endsWith(suffix);

    for (const record of records) {
      // A 记录先收着：SRV 可能比它早到。
      if (record.type === TYPE_A && record.address) {
        hosts.set(record.name, record.address);
        touched = true;
        continue;
      }

      if (record.type === TYPE_SRV && record.port && record.target) {
        /*
         * **必须过滤服务名**。
         *
         * 5353 是共享端口，同一张网卡上所有 mDNS 应答都会进这个 socket：
         * 我们问 `_googlecast._tcp.local`，Apple TV 却会连它的
         * `_airplay._tcp.local` / `_raop._tcp.local` 记录一起答回来。
         * 不过滤的话那台 Apple TV 会被当成 Cast 设备（端口 5000、没有 id、
         * 型号退化成 "Google Cast"），用户点投放只会收到 ECONNREFUSED。
         *
         * 判据用「记录名以 `.<service>` 结尾」：服务实例的 SRV 名恒为
         * `<实例名>.<服务名>`，而实例名里即便带点也不影响后缀匹配。
         */
        if (!belongs(record.name)) continue;

        // SRV 的 name 是实例全名，去掉服务后缀就是实例名。
        const instance = record.name.slice(0, -(suffix.length));
        const entry = partial.get(instance) ?? {};
        entry.host = record.target;
        entry.port = record.port;
        entry.address = hosts.get(record.target);
        partial.set(instance, entry);
        touched = true;
        continue;
      }

      if (record.type === TYPE_TXT && record.kv) {
        // TXT 同理：别的服务的 TXT 不该混进来。
        if (!belongs(record.name)) continue;
        const instance = record.name.slice(0, -(suffix.length));
        const entry = partial.get(instance) ?? {};
        entry.txt = record.kv;
        partial.set(instance, entry);
        touched = true;
      }
    }

    if (touched) flush();
  });

  socket.on('error', (error) => {
    /*
     * 端口被占用是最常见的一种：Windows 的系统 mDNS 服务（以及装了
     * Bonjour 的机器）会占着 5353。这时收不到任何设备是**协议层失败**，
     * 不是「局域网里没有设备」，必须让上层能区分，否则用户只会看到
     * 一个空列表，无从判断该去关哪个服务。
     */
    if (!closed) {
      closed = true;
      try {
        socket.close();
      } catch {
        // 已经关了。
      }
      onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  });

  socket.bind(MDNS_PORT, () => {
    if (closed) return;
    try {
      socket.addMembership(MDNS_ADDRESS);
      // 主动问一次，不用等设备自己广播。
      const query = buildMdnsQuery(service);
      socket.send(query, MDNS_PORT, MDNS_ADDRESS);
    } catch {
      // 没有可用网卡（比如纯离线）：静默失败，discover 会返回空列表。
    }
  });

  return {
    stop(): void {
      if (closed) return;
      closed = true;
      try {
        socket.dropMembership(MDNS_ADDRESS);
      } catch {
        // 没加入成功过。
      }
      try {
        socket.close();
      } catch {
        // 已经关了。
      }
      partial.clear();
      hosts.clear();
      reported.clear();
    },
  };
}

/**
 * 扫一轮就停：给「点一下扫描」用。
 *
 * 设备收到查询后通常在几十毫秒内应答，但有的会随机延迟（RFC 6762 要求），
 * 所以窗口给到 2.5 秒。
 */
/** 一轮扫描的结果。`error` 非空说明监听就没起来，列表为空不代表没有设备。 */
export interface MdnsScanResult {
  services: MdnsService[];
  error: string;
}

export function scanMdnsService(service: string, timeoutMs = 2500): Promise<MdnsScanResult> {
  return new Promise((resolve) => {
    const found = new Map<string, MdnsService>();
    let failure = '';

    const watcher = watchMdnsService(
      { service },
      (item) => {
        found.set(`${item.instance}@${item.address}:${item.port}`, item);
      },
      (error) => {
        // 端口被占用时提前收工，别让用户白等满 2.5 秒。
        failure = error.message.includes('EADDRINUSE')
          ? 'mDNS 端口 5353 被占用（可能开着 Bonjour 或系统 mDNS 服务）'
          : `mDNS 监听失败：${error.message}`;
      },
    );

    setTimeout(() => {
      watcher.stop();
      resolve({ services: [...found.values()], error: failure });
    }, timeoutMs);
  });
}

/**
 * 本机可用的 IPv4 地址，用于提示「在哪个网段」。
 *
 * 实现在 `../localNet.ts`：DLNA 侧原本也有一份逐字相同的代码，
 * 合并到一处避免两边显示的网段不一致。
 */
export { localIPv4Addresses } from '../localNet';
