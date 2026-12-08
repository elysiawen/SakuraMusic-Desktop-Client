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

/**
 * 把整个报文解成记录列表。
 *
 * **必须读三个段：应答(AN) + 权威(NS) + 附加(AR)。**
 *
 * 这不是「保险起见多读一点」——mDNS 的真实报文结构就是：
 *
 *     QD=0  AN=1  NS=0  AR=4
 *     [an] PTR:_mi-connect._udp.local
 *     [ar] SRV:SoundFlow-Pad(HEyl21v15g)._mi-connect._udp.local
 *          TXT:SoundFlow-Pad(HEyl21v15g)._mi-connect._udp.local
 *          A:SoundFlow-Pad(HEyl21v15g).local
 *          AAAA:...
 *
 * 设备只把 PTR 放应答段，SRV/TXT/A 全塞在附加段（RFC 6763 允许且实际
 * 实现普遍这么做）。只读 AN 的话拿到的是一堆只有服务名、没有 host、
 * 没有 port、没有 TXT 的空壳记录——`flush()` 里 `!entry.port || !entry.host`
 * 每次都成立，**一台设备都上报不了**。
 *
 * 之前妙播设备全靠 8899 端口扫描兜底，名字永远是 IP，根因就在这里。
 * 对照 miplay-cast `discovery.ts:99`：`for (let i = 0; i < an + ns + ar; i++)`。
 */
export function parseMdnsPacket(buffer: Buffer): DnsRecord[] {
  if (buffer.length < 12) return [];

  const qdCount = buffer.readUInt16BE(4);
  const anCount = buffer.readUInt16BE(6);
  const nsCount = buffer.readUInt16BE(8);
  const arCount = buffer.readUInt16BE(10);
  const records: DnsRecord[] = [];

  let offset = 12;
  // 跳过问题段。
  for (let i = 0; i < qdCount; i++) {
    const { next } = readName(buffer, offset);
    offset = next + 4;
    if (offset > buffer.length) return records;
  }

  const total = anCount + nsCount + arCount;
  for (let i = 0; i < total; i++) {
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

/**
 * 拼一个 PTR 查询报文。
 *
 * `service` 可以是单个服务名，也可以是多个——多个服务放在同一个报文里
 * 一次问完，比发多个包更省事，也避免设备对连续查询做限速。
 */
export function buildMdnsQuery(service: string | string[]): Buffer {
  const services = Array.isArray(service) ? service : [service];
  const questions: Buffer[] = [];

  for (const svc of services) {
    const parts = svc.split('.').filter(Boolean);
    const labels: Buffer[] = [];
    for (const part of parts) {
      const bytes = Buffer.from(part, 'utf8');
      labels.push(Buffer.from([bytes.length]), bytes);
    }
    labels.push(Buffer.from([0]));
    const qname = Buffer.concat(labels);

    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(TYPE_PTR, 0);
    /*
     * 0x8001 = QCLASS IN + QU 位。
     *
     * QU（unicast response requested）让设备用**单播**回给我们，而不是
     * 组播。少了这一位，设备可能选择组播应答，而 Windows 上多个进程
     * 抢同一个 5353 时组播分发并不保证每个 socket 都收到——
     * 单播是点对点发到我们的源端口，稳得多。
     *
     * 对照 miplay-cast `discovery.ts:53`：`tail.writeUInt16BE(0x8001, 2)`。
     */
    tail.writeUInt16BE(0x8001, 2);

    questions.push(Buffer.concat([qname, tail]));
  }

  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // ID 固定 0
  header.writeUInt16BE(0, 2); // 标准查询
  header.writeUInt16BE(services.length, 4); // QDCOUNT
  header.writeUInt16BE(0, 6);

  return Buffer.concat([header, ...questions]);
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
  /**
   * 这条记录来自哪个服务名（多服务查询时用来区分来源）。
   *
   * 单服务查询时等于传入的那个服务名，不会是 `undefined`。
   */
  serviceName: string;
}

export interface MdnsWatchOptions {
  /** 服务类型，例如 `_googlecast._tcp.local`。可以是多个。 */
  service: string | string[];
  /** 单个设备在这么久没再出现就从列表里移除。 */
  staleMs?: number;
}

/**
 * 持续监听 mDNS 服务。
 *
 * 返回一个可停止的句柄，`onService` 在每次发现/更新时调用。
 * 关掉时务必 `stop()`：5353 是共享端口，留着 socket 会一直收全网广播。
 *
 * **开两个 socket**，这是必须的，不是冗余：
 *
 *   1. 绑 **5353**：收组播应答。大部分设备（电视、音箱）走这条路。
 *   2. 绑 **临时端口**：收**单播**应答。
 *
 * 有些设备（实测小米平板 `SoundFlow-Pad`）**只回单播**——它收到查询后
 * 不往 224.0.0.251 组播，而是直接发回请求方的源端口。查询报文里的
 * QU 位（0x8001）就是「请单播回我」的意思，设备照做了，但如果我们
 * 只绑 5353，那个单播包发到 5353 之外的临时端口，**永远收不到**。
 *
 * 实测对照（同一网络、同一时刻）：
 *     绑 5353    → 只扫到电视
 *     绑临时端口 → 电视 + 平板 SoundFlow-Pad
 *
 * 对照 miplay-cast `discovery.ts:295-330`：它对
 * `[MDNS_PORT, MDNS_PORT_LEGACY]` 各开一个 socket，第二个 `bind(0)`。
 * 我们不开 5355——实测该端口无任何设备应答。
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
  const serviceList = Array.isArray(service) ? service : [service];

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
      const address = entry.address ?? hosts.get(entry.host.toLowerCase());
      if (!address) continue;

      const txt = entry.txt ?? {};
      /*
       * 去重 key **必须包含 TXT 内容**。
       *
       * 只按 `instance@address:port` 去重有两个坑：
       *
       * 1. **TXT 晚到会被永久丢弃**。RFC 6763 允许 SRV 和 TXT 分报文发。
       *    先收到 SRV 时 `entry.txt` 还是空的，flush 上报 `txt={}`；
       *    之后 TXT 到了，key 已存在 → `continue` → TXT 永远拿不到。
       *    结果就是设备名退化成一串 idHash。
       *
       * 2. **TXT 更新收不到**。设备改名或缓存刷新时只重发 TXT，
       *    同样被 key 挡住，界面上名字永远停在第一次看到的值。
       *
       * 把 TXT 序列化进 key 之后，内容变了就是新 key，能正常上报；
       * 内容没变仍然去重，不会重复回调。
       */
      const txtKey = Object.keys(txt).length === 0
        ? ''
        : JSON.stringify(Object.keys(txt).sort().map((k) => [k, txt[k]]));
      const key = `${instance}@${address}:${entry.port}#${txtKey}`;
      if (reported.has(key)) continue;
      reported.add(key);

      onService({
        instance,
        host: entry.host,
        port: entry.port,
        address,
        txt,
        serviceName: entry.serviceName ?? serviceList[0],
      });
    }
  };

  /**
   * 处理一个 mDNS 报文。
   *
   * 两个 socket 共用这一份逻辑——它们收到的报文结构完全一样，
   * 只是传输方式不同（组播 vs 单播）。
   */
  const handleMessage = (message: Buffer): void => {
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
    const suffixes = serviceList.map((s) => ({
      raw: s,
      suffix: `.${s.toLowerCase()}`,
    }));

    /**
     * 这条记录属于哪个服务？
     *
     * 多个服务共用一个 socket 时必须逐条判断——否则
     * `_airplay._tcp.local` 的 TXT 会被当成妙播的 TXT 混进来。
     */
    const matchService = (name: string): { raw: string; suffix: string } | null => {
      const lower = name.toLowerCase();
      for (const s of suffixes) {
        if (lower.endsWith(s.suffix)) return s;
      }
      return null;
    };

    for (const record of records) {
      // A 记录先收着：SRV 可能比它早到。
      if (record.type === TYPE_A && record.address) {
        /*
         * **主机名按小写存。**
         *
         * DNS 名字大小写不敏感（RFC 4343），但 `readName` 是原样返回的。
         * 设备可能在 SRV 里写 `Chromecast-ABC.local`、在 A 记录里写
         * `chromecast-abc.local`（不同厂商实现确实会不一致）。
         *
         * 不做归一的话 `hosts.get()` 未命中 → `entry.address` 是 undefined
         * → `flush()` 里同样未命中 → `continue` → **这台设备永远不上报**，
         * 只能退回端口扫描，名字变成 IP。
         *
         * 本文件对服务名已经做了小写归一（见 `readName` 附近的处理），
         * 主机名这里补上。
         */
        hosts.set(record.name.toLowerCase(), record.address);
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
        const m = matchService(record.name);
        if (!m) continue;

        // SRV 的 name 是实例全名，去掉服务后缀就是实例名。
        const instance = record.name.slice(0, -m.suffix.length);
        const entry = partial.get(instance) ?? {};
        entry.host = record.target;
        entry.port = record.port;
        // 和 `hosts.set` 一致按小写查：DNS 名字大小写不敏感。
        entry.address = hosts.get(record.target.toLowerCase());
        entry.serviceName = m.raw;
        partial.set(instance, entry);
        touched = true;
        continue;
      }

      if (record.type === TYPE_TXT && record.kv) {
        // TXT 同理：别的服务的 TXT 不该混进来。
        const m = matchService(record.name);
        if (!m) continue;
        const instance = record.name.slice(0, -m.suffix.length);
        const entry = partial.get(instance) ?? {};
        entry.txt = record.kv;
        entry.serviceName = entry.serviceName ?? m.raw;
        partial.set(instance, entry);
        touched = true;
      }
    }

    if (touched) flush();
  };

  /*
   * 两个 socket：
   *   multicastSocket 绑 5353，收组播应答
   *   unicastSocket   绑临时端口，收单播应答
   */
  const multicastSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const unicastSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  multicastSocket.on('message', handleMessage);
  unicastSocket.on('message', handleMessage);

  multicastSocket.on('error', (error) => {
    /*
     * 端口被占用是最常见的一种：Windows 的系统 mDNS 服务（以及装了
     * Bonjour 的机器）会占着 5353。这时收不到任何设备是**协议层失败**，
     * 不是「局域网里没有设备」，必须让上层能区分，否则用户只会看到
     * 一个空列表，无从判断该去关哪个服务。
     *
     * 注意只看组播 socket 的错——单播 socket 绑的是临时端口，
     * 不会 EADDRINUSE，它的错误没有诊断价值。
     */
    if (!closed) {
      closed = true;
      for (const s of [multicastSocket, unicastSocket]) {
        try { s.close(); } catch { /* 已经关了 */ }
      }
      onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  });
  // 单播 socket 的错误不影响主流程，静默忽略。
  unicastSocket.on('error', () => { /* 临时端口绑不上就退化成只有组播 */ });

  /** 发一次查询（两个 socket 都发，让设备两种回法都能到达我们）。 */
  const sendQuery = (): void => {
    if (closed) return;
    const query = buildMdnsQuery(serviceList);
    for (const s of [multicastSocket, unicastSocket]) {
      try {
        s.send(query, MDNS_PORT, MDNS_ADDRESS);
      } catch {
        // 该 socket 还没就绪或已关。
      }
    }
  };

  multicastSocket.bind(MDNS_PORT, () => {
    if (closed) return;
    try {
      multicastSocket.addMembership(MDNS_ADDRESS);
    } catch {
      // 没有可用网卡（比如纯离线）：静默失败，discover 会返回空列表。
      return;
    }
    sendQuery();
    /*
     * 再补一枪。
     *
     * 有的设备在刚开机/刚切网时会把第一条查询丢掉（RFC 6762 允许延迟应答，
     * 但实现常直接丢）。第二次发送成本几乎为零，能救回这种情况。
     *
     * 对照 miplay-cast `discovery.ts:320-326`。
     */
    setTimeout(sendQuery, 800);
  });

  /*
   * 绑端口 0 = 让系统分配临时端口。
   *
   * **不加 addMembership**：这个 socket 只负责收单播应答，不需要组播成员身份。
   * 加了反而会和上面那个抢组播分发。
   */
  unicastSocket.bind(0, () => {
    if (closed) return;
    sendQuery();
    setTimeout(sendQuery, 800);
  });

  return {
    stop(): void {
      if (closed) return;
      closed = true;
      try {
        multicastSocket.dropMembership(MDNS_ADDRESS);
      } catch {
        // 没加入成功过。
      }
      for (const s of [multicastSocket, unicastSocket]) {
        try { s.close(); } catch { /* 已经关了 */ }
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
  return scanMdnsServices([service], timeoutMs);
}

/**
 * 扫一轮多个服务就停。
 *
 * **只开一个 socket**，把所有服务名放进同一个查询报文（QDCOUNT=N）。
 *
 * 为什么不给每个服务各开一个：Windows 上多个 socket 绑同一 UDP 端口时，
 * 组播分发不保证每个 socket 都收到，后绑的会抢走前面的。妙播要查四个服务，
 * 各开一个的结果就是「有时扫得到、有时扫不到」。
 *
 * 对照 miplay-cast `discovery.ts:295-330`：它也是两个端口各一个 socket，
 * 把 `services` 数组一次塞进查询。
 *
 * @param onItem 每发现一台就回调一次（**不等超时**）。界面靠它做增量展示：
 *               设备通常在几十毫秒内应答，用户不该为了等一台慢设备
 *               对着空列表坐满 2.5 秒。回调可能对同一台设备触发多次
 *               （TXT 晚到会合并后重报），调用方按 id 去重即可。
 */
export function scanMdnsServices(
  serviceList: readonly string[],
  timeoutMs = 2500,
  onItem?: (item: MdnsService) => void,
): Promise<MdnsScanResult> {
  return new Promise((resolve) => {
    const found = new Map<string, MdnsService>();
    let failure = '';
    /** 只结算一次：提前收工和超时收工不能都执行。 */
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      watcher.stop();
      resolve({ services: [...found.values()], error: failure });
    };

    const watcher = watchMdnsService(
      { service: [...serviceList] },
      (item) => {
        const key = `${item.instance}@${item.address}:${item.port}`;
        const isNew = !found.has(key);
        found.set(key, item);
        /*
         * 增量回调：新设备、或已知设备的 TXT 变了（名字可能从 idHash
         * 升级成真名）都要推。`watchMdnsService` 内部已经按 TXT 内容去重，
         * 这里再判一次只是为了不重复推完全相同的记录。
         */
        if (isNew || onItem) onItem?.(item);
      },
      (error) => {
        /*
         * 端口被占用时**真的提前收工**，别让用户白等满 2.5 秒。
         *
         * 之前这里只记下 `failure`，promise 仍然等到 `setTimeout`
         * 才 resolve。表现：Windows 上 5353 被 Bonjour 占用时，
         * 一台设备都扫不到，用户还要等满超时；加上 Cast 的 `discover`
         * 还会再等端口扫描那 4 秒，就是「点扫描，卡 4 秒，空列表」。
         *
         * 端口都绑不上，后面也不可能再收到任何包，等下去没有意义。
         */
        failure = error.message.includes('EADDRINUSE')
          ? 'mDNS 端口 5353 被占用（可能开着 Bonjour 或系统 mDNS 服务）'
          : `mDNS 监听失败：${error.message}`;
        if (error.message.includes('EADDRINUSE')) finish();
      },
    );

    timer = setTimeout(finish, timeoutMs);
  });
}

/**
 * 本机可用的 IPv4 地址，用于提示「在哪个网段」。
 *
 * 实现在 `../localNet.ts`：DLNA 侧原本也有一份逐字相同的代码，
 * 合并到一处避免两边显示的网段不一致。
 */
export { localIPv4Addresses } from './localNet';
