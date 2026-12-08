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

import {
  scanMdnsServices,
  watchMdnsService,
  type MdnsService,
  type MdnsWatcher,
} from '../mdns.js';
import { scanCastPorts } from '../portScan.js';

const SERVICE_MI_CONNECT = '_mi-connect._udp.local';
const SERVICE_LYRA = '_lyra-mdns._udp.local';

/**
 * 妙播可能出现的全部 mDNS 服务名。
 *
 * 不同固件广播的服务不一样，只查其中一两个会「在我这儿能扫到」：
 *   `_mi-connect._udp.local`    主流，所有参考实现都查
 *   `_lyra-mdns._udp.local`     HyperOS 3 的接续通道（平板只广播这个）
 *   `_miplay_lan._tcp.local`    sound-share 探这个，能扫到前两个漏掉的
 *   `_miplay_audio._tcp.local`  lx06 的 mpas 接收端注册的
 *
 * 实测（2026-12）：电视走 `_mi-connect`，平板只走 `_lyra-mdns`。
 *
 * 对照 miplay-cast `constants.ts:183-185`。
 */
const ALL_SERVICES = [
  SERVICE_MI_CONNECT,
  SERVICE_LYRA,
  '_miplay_lan._tcp.local',
  '_miplay_audio._tcp.local',
] as const;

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
  serviceType: 'mi-connect' | 'lyra' | 'miplay-lan' | 'miplay-audio';
  /** 是否声明了 MiPlay 应用 `apps=[5]`。 */
  advertisesMiPlay: boolean;
  /** 原始 TXT 字段，供上层调试（sec、idHash 等可能影响认证策略）。 */
  txt: Record<string, string>;
}

type ServiceKind = MiPlaySpeaker['serviceType'];

/** 服务名 → 内部标识。 */
function kindOf(service: string): ServiceKind {
  if (service.includes('lyra')) return 'lyra';
  if (service.includes('miplay_lan')) return 'miplay-lan';
  if (service.includes('miplay_audio')) return 'miplay-audio';
  return 'mi-connect';
}

/** 妙播在 TXT `apps` 数组里的应用 id。 */
const APP_ID_MIPLAY = 5;

/**
 * `apps` TXT 字段里是否含妙播。
 *
 * 字段格式是 `[2, 5, 7]`（也可能没空格）。**必须解析成数字再比**，
 * 不能用 `apps.includes('5')`——那是子串匹配，会把这些误判成支持妙播：
 *
 *     [15]        ← 含字符 '5'
 *     [51]        ← 含字符 '5'
 *     [2, 50, 7]  ← 含字符 '5'
 *
 * 误判的后果不是「多显示一台」这么轻：`advertisesMiPlay` 参与
 * `speakerRank`，一条误判记录会盖掉同一 IP 上真实记录的名字。
 *
 * 对照 miplay-cast `discovery.ts:146-152`。
 */
function advertisesMiPlay(apps: string): boolean {
  if (!apps) return false;
  const ids = apps
    .replace(/[[\]]/g, '')
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10));
  return ids.includes(APP_ID_MIPLAY);
}

/** 实例名里去掉服务后缀，并剥掉 mDNS 的唯一性后缀 `(HEyl21v15g)`。 */
function cleanInstanceName(instance: string, service: string): string {
  const suffix = `.${service}`;
  let name = instance.toLowerCase().endsWith(suffix.toLowerCase())
    ? instance.slice(0, -suffix.length)
    : instance;
  /*
   * mDNS 会为了「同名冲突」在实例名后加 `(随机串)`：
   *   `SoundFlow-Pad(HEyl21v15g)` → `SoundFlow-Pad`
   *   `Sakura.小文的Redmi 智能电视 A Pro 55英寸(_YpPF-sHby)` → 去掉括号
   *
   * 实测平板和电视都带这个后缀。不剥掉的话卡片标题会显示成
   * 「SoundFlow-Pad(HEyl21v15g)」，比 IP 好但依然难看。
   */
  name = name.replace(/\s*\([A-Za-z0-9_-]{6,}\)\s*$/, '');
  return name.trim() || instance;
}

/** 服务名 → Speaker，同一 IP 多条记录按优先级合并。 */
function toSpeaker(service: MdnsService, serviceName: string): MiPlaySpeaker {
  const instance = service.instance;
  const kind = kindOf(serviceName);
  /*
   * 名字优先级：TXT `name` > 实例名（剥掉括号后缀）。
   *
   * TXT `name` 是设备自己报的用户可见名（「Sakura.小文的Redmi 智能电视」），
   * 实例名通常一样但可能被 mDNS 加了冲突后缀。
   */
  const txtName = service.txt.name?.trim();
  const name = txtName || cleanInstanceName(instance, serviceName);
  /*
   * 型号：优先 TXT `model`，否则主机名前缀（LX06.local → LX06）。
   *
   * 两个坑：
   *
   * 1. TXT 里的 `model` 有时是**数字**（电视回 `"2"`、平板回 `"4"`），
   *    那是内部机型编号，不是人话。显示层会跳过纯数字。
   *
   * 2. `service.host` 是 SRV 的 target（`SoundFlow-Pad(HEyl21v15g).local`），
   *    取前缀会得到实例名本身——那是名字，不是型号。真正的型号要
   *    `GET_DEVICE_INFO(0x001e)` 才知道。所以这里**只在 TXT 有 model 时**填，
   *    否则留空串，交给显示层兜底。
   */
  const txtModel = service.txt.model?.trim() ?? '';
  const model = /^[0-9]+$/.test(txtModel) ? '' : txtModel;
  const apps = service.txt.apps || '';
  return {
    instance,
    name,
    model,
    host: service.address,
    srvPort: service.port,
    serviceType: kind,
    advertisesMiPlay: advertisesMiPlay(apps) || kind !== 'mi-connect',
    txt: service.txt,
  };
}

/**
 * 这个名字有多「像人话」。
 *
 * 同一台设备可能同时广播友好名（`SoundFlow-Pad`）和纯 idHash
 * （`07396A95`、`EE207FBA`）。合并记录时要选前者。
 *
 * 判据（对照 miplay-cast `discovery.ts:159-167`，另加中文支持）：
 *   - 有连续 3 个以上拉丁字母 → 加分（`SoundFlow-Pad`、`Sakura.小文的电视`）
 *   - **含中日韩汉字 → 加分**（`客厅电视`、`我的平板`）
 *   - 含空格 → 加分
 *   - 纯十六进制 id → 大幅减分
 *   - 纯 IP → 大幅减分
 *
 * 中文那条是我们额外加的。miplay-cast 只有拉丁字母判据，
 * 对纯中文名（`客厅电视`）只拿到长度分——一个 4 字中文名得 4 分，
 * 而 8 位 idHash `07396A95` 先拿 8 分再被扣 40，最终 -32，
 * 还是能正确选中文名。但如果有更长的 idHash（如 16 位 MAC 风格
 * `FC702E62F2DE`），16 - 40 = -24 仍低于 4，也没问题。
 *
 * 真正会出问题的是**短中文名**：`电视`（2 分）vs `AB12`（4 分，
 * 不匹配 `^[0-9A-F]{6,}$` 所以不扣分）——会选错。加上汉字加分后
 * `电视` 得 22 分，稳赢。
 */
function scoreName(name: string): number {
  if (!name) return 0;
  let score = name.length;
  if (/[a-z]/i.test(name) && /[a-z]{3,}/i.test(name)) score += 20;
  // 中日韩汉字：中文设备名（`客厅电视`、`我的平板`）几乎必然是人起的
  if (/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(name)) score += 20;
  if (/\s/.test(name)) score += 10;
  if (/^[0-9A-F]{6,}$/i.test(name)) score -= 40;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name)) score -= 50;
  return score;
}

/**
 * 同一 IP 多条记录的优先级。
 *
 * `advertisesMiPlay` 最高（明确声明支持妙播）；
 * `mi-connect` 比 `lyra` 高——前者带完整 TXT（name/apps/version），
 * 后者常常只有 idHash。实测平板同时广播两个服务，`_mi-connect` 那条
 * 才有 `name`。
 */
function speakerRank(s: MiPlaySpeaker): number {
  return (
    (s.advertisesMiPlay ? 8 : 0) +
    (s.serviceType === 'mi-connect' ? 4 : 0) +
    (s.serviceType === 'miplay-lan' ? 3 : 0) +
    (s.serviceType === 'miplay-audio' ? 2 : 0) +
    (s.txt.name && s.txt.name.trim() !== '' ? 1 : 0)
  );
}

/**
 * 同一 IP 两条记录合并。
 *
 * **按字段合并，不是整条替换。**
 *
 * 同一台设备常同时广播 `_mi-connect` 和 `_lyra`：
 *   `_mi-connect` → name=`SoundFlow-Pad`、apps=`[5]`、dev、version
 *   `_lyra`       → 只有 AppData / MediumType，name 是 `07396A95` 这种 idHash
 *
 * 整条替换的话，谁 rank 高就全听谁的——rank 一旦因为
 * `advertisesMiPlay` 的实现细节翻转，名字就会从 `SoundFlow-Pad`
 * 退化成 `07396A95`。实测现在 rank 恰好是 mi-connect 高（13 vs 8），
 * 结果对，但这是巧合，不该依赖。
 *
 * 改成：rank 高的那条当基准，但**名字取更「像人话」的那个**，
 * TXT 两边合并（base 的键优先）。
 *
 * 对照 miplay-cast `discovery.ts:280-289`。
 */
function mergeSpeaker(base: MiPlaySpeaker, other: MiPlaySpeaker): MiPlaySpeaker {
  const aBetter = speakerRank(base) >= speakerRank(other);
  const primary = aBetter ? base : other;
  const secondary = aBetter ? other : base;
  return {
    ...primary,
    name: scoreName(secondary.name) > scoreName(primary.name)
      ? secondary.name
      : primary.name,
    model: primary.model || secondary.model,
    advertisesMiPlay: primary.advertisesMiPlay || secondary.advertisesMiPlay,
    txt: { ...secondary.txt, ...primary.txt },
  };
}

/**
 * 一轮扫描（给「点一下扫描」用）。
 *
 * mDNS 一次问四个服务 + 8899 端口扫描并行，两路按 host 合并。
 *
 * 2.5 秒窗口足够让大多数设备应答，有的设备会随机延迟到 2 秒左右。
 */
export interface MiPlayScanResult {
  speakers: MiPlaySpeaker[];
  /** 空串表示正常；非空是 mDNS 端口被占用等硬错误。 */
  error: string;
}

/**
 * @param onSpeaker 每发现一台就回调一次，**不等整轮结束**。
 *
 *   mDNS 应答通常在几十毫秒内到齐，而端口扫描（8899）要跑好几秒。
 *   之前两者用 `Promise.all` 一起等，用户必须等端口扫描全部跑完才能
 *   看到任何设备——哪怕是 mDNS 早就报上来的那台。
 *
 *   现在 mDNS 一有结果就推、端口扫描一有结果也推，界面按 id 去重
 *   增量展示。回调可能对同一台设备触发多次（mDNS 先给 IP 名、稍后
 *   TXT 到了给真名），调用方合并即可。
 */
export async function scanMiPlayServices(
  timeoutMs = 2500,
  onSpeaker?: (speaker: MiPlaySpeaker) => void,
): Promise<MiPlayScanResult> {
  const byHost = new Map<string, MiPlaySpeaker>();

  /**
   * 上一次上报的「有效内容」签名，用来抑制重复回调。
   *
   * 设备会周期广播，同一条记录可能来很多次；收尾时还会把最终列表
   * 再补一遍。`TXT` 里的 `TS`（时间戳）每次都变，不能直接比整个对象。
   *
   * 判据用「名字 + 型号 + 是否支持妙播」——这是用户能看出来的全部。
   */
  const lastSig = new Map<string, string>();

  /**
   * 合并一条 speaker 并增量上报。
   *
   * 同一个 host 可能先由 mDNS 报（有名字、无 miName），再由端口扫描报
   * （只有 IP）。`mergeSpeaker` 负责挑更好的字段，这里只管上报。
   */
  const report = (s: MiPlaySpeaker): void => {
    const existing = byHost.get(s.host);
    const merged = existing ? mergeSpeaker(existing, s) : s;
    byHost.set(s.host, merged);

    const sig = `${merged.name}|${merged.model}|${merged.advertisesMiPlay}`;
    if (lastSig.get(s.host) === sig) return;
    lastSig.set(s.host, sig);
    onSpeaker?.(merged);
  };

  /*
   * mDNS 一次问完四个服务 + 8899 端口扫描并行。
   *
   * **关键改动**：原来是对每个服务各调一次 `scanMdnsService`（各自 bind 5353）。
   * Windows 上多个 socket 绑同一 UDP 端口时，组播分发不保证每个 socket 都收到，
   * 而且后绑的会抢走前面的——结果就是「有时能扫到、有时扫不到」。
   *
   * 现在只开**一个** socket，把四个服务名放进同一个查询报文
   * （QDCOUNT=4），一次问完。对照 miplay-cast `discovery.ts:295-330`。
   */
  const mdnsTask = scanMdnsServices(ALL_SERVICES, timeoutMs, (item) => {
    const s = toSpeaker(item, item.serviceName);
    if (!s.advertisesMiPlay) return; // 不支持妙播的忽略
    report(s);
  }).then((r) => {
    /*
     * 收尾时再补一遍：`onItem` 只覆盖「扫描过程中到达的」，
     * 而 `scanMdnsServices` 的最终列表里可能有更完整的合并结果
     * （同一实例的 SRV/TXT/A 分属不同报文，晚到的会补齐字段）。
     */
    for (const item of r.services) {
      const s = toSpeaker(item, item.serviceName);
      if (s.advertisesMiPlay) report(s);
    }
    return r;
  });

  /*
   * 端口扫描兜底：扫到 8899 的 IP 就立刻上报，不等 mDNS 那 2.5 秒窗口。
   *
   * 这条路径专门服务「不广播 mDNS 的老设备」，它们的唯一线索就是
   * 8899 端口。之前它和 mDNS 一起被 `Promise.all` 等，白白拖慢了
   * mDNS 已经扫到的那批设备的展示。
   *
   * **窗口必须和 mDNS 一致，不能自己写死 5000。**
   *
   * /24 网段 254 个地址、并发 128、单地址 600ms 超时，最坏
   * 254/128 × 600 ≈ 1.2 秒就扫完了。给 5000 只是让 `discover()` 多阻塞
   * 两秒半——`Promise.all` 会等它，`scanning` 的转圈就跟着多转两秒半。
   * 增量上报让设备早就显示了，但「扫描中」的状态迟迟不退。
   */
  const portTask = scanCastPorts({
    port: CONTROL_PORT,
    timeoutMs,
    concurrency: 128,
    onFound: (host) => {
      // mDNS 已经覆盖的不重复报（它给的名字更好）
      if (byHost.has(host)) return;
      report({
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
    },
  });

  const [mdns, portFoundIps] = await Promise.all([mdnsTask, portTask]);

  const error = mdns.error;

  // 端口扫描的最终列表再补一遍（`onFound` 期间可能漏掉并发窗口）
  for (const host of portFoundIps) {
    if (byHost.has(host)) continue; // mDNS 已经覆盖了
    report({
      instance: host,
      name: host,
      model: '',
      host,
      srvPort: CONTROL_PORT,
      serviceType: 'mi-connect',
      advertisesMiPlay: true,
      txt: {},
    });
  }

  // 两种来源都展示：mDNS 有 apps=[5] 的，或者端口扫描扫到 8899 的。
  const speakers = [...byHost.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

  return { speakers, error };
}

/**
 * 持续监听妙播服务。
 *
 * 每收到一条记录都调用 `onSpeaker`，同 host 多次回调是正常的（设备会周期广播）。
 *
 * **一个 watcher 问全部四个服务**，不是每个服务一个——见
 * `scanMiPlayServices` 里关于「多 socket 抢 5353」的说明。
 */
export function watchMiPlayServices(
  onSpeaker: (speaker: MiPlaySpeaker) => void,
  onError?: (error: Error) => void,
): MdnsWatcher {
  const cache = new Map<string, MiPlaySpeaker>();

  const watcher = watchMdnsService(
    { service: [...ALL_SERVICES] },
    (svc) => {
      const s = toSpeaker(svc, svc.serviceName);
      if (!s.advertisesMiPlay) return; // 不支持妙播的忽略
      const existing = cache.get(s.host);
      const merged = existing ? mergeSpeaker(existing, s) : s;
      /*
       * 只在内容真的变了才回调，否则设备每次周期广播都会触发一次。
       *
       * 判据用「名字或 TXT 变了」——TXT 里 `TS`（时间戳）每次广播都不同，
       * 所以不能直接比整个对象，会一直变。名字变才是用户关心的。
       */
      if (existing && existing.name === merged.name) return;
      cache.set(s.host, merged);
      onSpeaker(merged);
    },
    onError,
  );

  return {
    stop(): void {
      watcher.stop();
      cache.clear();
    },
  };
}
