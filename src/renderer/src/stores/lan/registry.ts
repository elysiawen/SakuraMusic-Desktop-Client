import type { Component } from 'vue';
import { computed, ref, type ComputedRef } from 'vue';
import CastDeviceCard from '@/components/lan/CastDeviceCard.vue';
import DlnaDeviceCard from '@/components/lan/DlnaDeviceCard.vue';
import MiPlayDeviceCard from '@/components/lan/MiPlayDeviceCard.vue';
import { useCastStore } from '@/stores/lan/cast';
import { useDlnaStore } from '@/stores/lan/dlna';
import { useMiPlayStore } from '@/stores/lan/miplay';

/**
 * 局域网投放的协议注册表。
 *
 * 为什么要有这一层：设备页原先到处是 `dlna.xxx || cast.xxx` 这种手写合并，
 * 加第三个协议时必然漏掉某一处（实际就漏了「局域网栏可见性」，
 * 导致只开 Cast 时整栏不出现）。这里把「一个协议要提供什么」定成契约，
 * 视图只遍历列表，不再认识任何具体协议。
 *
 * 加新协议（比如 AirPlay）只需要三步：
 * 1. 写 `stores/lan/airplay.ts`，对外暴露这里约定的字段；
 * 2. 写卡片组件；
 * 3. 在下面的 `buildProtocols()` 里加一项。
 * 视图、设置页的聚合逻辑都不用动。
 */

/** 播放状态的最小公共形状。DLNA 的 TransportState 和 Cast 的 playerState 都已归一到这套词汇。 */
export interface LanPlaybackState {
  state: string;
  positionSeconds: number;
  durationSeconds: number;
}

/** 一台局域网设备。各协议的具体字段不同，视图只用到 id 和渲染用不到的元数据。 */
export interface LanDevice {
  id: string;
}

/**
 * 一个协议的对外契约。
 *
 * 用 getter 而不是快照值：对象只构造一次，读取时才去 store 里取，
 * 这样既保持响应性，又不会每次重渲染都造一批新对象。
 */
export interface LanProtocol<TDevice extends LanDevice = LanDevice> {
  /** 稳定标识，用作 v-for 的 key；也是配置字段前缀（`<key>Enabled`）。 */
  key: string;
  /** 分组标题，例如「DLNA」。 */
  label: string;
  /** 设置页里的说明文字。 */
  desc: string;
  /** 设置里这一套协议是否开启。 */
  readonly enabled: boolean;
  /** 扫到的设备。 */
  readonly devices: TDevice[];
  /** 本机局域网地址。 */
  readonly localAddresses: Array<{ address: string; iface: string }>;
  /** 正在扫描。 */
  readonly scanning: boolean;
  /** 至少扫过一次。 */
  readonly scanned: boolean;
  /**
   * 协议层的错误（端口被占用等）。
   *
   * 与「没扫到设备」是两回事：这个非空说明监听根本没起来，
   * 空列表不代表局域网里没有设备。
   */
  readonly error: string;
  /** 正在投放的设备 id。 */
  readonly activeId: string | null;
  /** 正在投放设备的状态。 */
  readonly activeState: LanPlaybackState | null;
  /** 设备卡片组件，接收 `renderer` 属性。 */
  card: Component;

  /** 同步开关。 */
  setEnabled: (next: boolean) => void;
  scan: () => Promise<void>;
  ensureScanned: () => Promise<void>;
  /** 手动按地址接入；成功返回 true。 */
  addManually: (text: string) => Promise<boolean>;
  /**
   * 离开页面时停掉轮询。
   *
   * 只停轮询、不断开投放：用户切到别的页面时音乐该继续放。
   */
  dispose: () => void;
  /** 手动添加输入框的提示语。 */
  manualHint: string;
  /**
   * 这段输入是否该交给本协议处理。
   *
   * 注册表按顺序问，第一个返回 true 的接手。
   * 所以**规则更严格的协议要排在前面**——Cast 只认纯 IP，
   * DLNA 认带协议头或路径的地址，顺序反了会把 IP 抢走。
   */
  match: (text: string) => boolean;
}

/** Cast 的地址形态：纯 IP，可带端口。 */
const CAST_ADDRESS = /^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/;

export interface LanProtocolsOptions {
  /**
   * 读某个协议的开关状态。
   *
   * 设备页传 `undefined`（它用 `setEnabled` 推状态进来）；
   * 设置页传配置读取器，用来渲染开关。
   */
  readFlag?: (key: string) => boolean;
  /** 写某个协议的开关。设置页传 `patchConfig` 的包装。 */
  writeFlag?: (key: string, next: boolean) => void;
}

/**
 * 构造协议列表。
 *
 * 必须放在 setup 里调用：两个 store 都要在这里实例化。
 */
export function useLanProtocols(options: LanProtocolsOptions = {}): {
  protocols: LanProtocol[];
  /** 有没有任何协议被启用。全部关闭时局域网栏整栏隐藏。 */
  anyEnabled: ComputedRef<boolean>;
  /** 任一协议在扫描。 */
  anyScanning: ComputedRef<boolean>;
  /** 设备总数。 */
  totalDevices: ComputedRef<number>;
  /** 正在出声的设备数。 */
  playingCount: ComputedRef<number>;
  /** 本机地址并集，去重。 */
  localAddresses: ComputedRef<string[]>;
  /** 正在投放的协议，没有则 null。 */
  castingProtocol: ComputedRef<LanProtocol | null>;
  /**
   * 协议层错误的汇总文本；正常时为空串。
   *
   * 界面用它区分「没扫到设备」和「监听失败」——
   * 后者必须显式告诉用户，否则空列表会被误读成「局域网里没有设备」。
   */
  errorText: ComputedRef<string>;
  /** 扫描所有已启用的协议（并发）。 */
  scanAll: () => Promise<void>;
  /** 离开页面时停掉所有协议的轮询。 */
  disposeAll: () => void;
  /** 把输入交给第一个匹配的已启用协议。 */
  addManually: (text: string) => Promise<boolean>;
  /** 手动添加的提示语：只开一个协议时给出精确提示。 */
  manualHint: ComputedRef<string>;
  /**
   * 设置页的开关列表。
   *
   * 由注册表生成，设置页只负责渲染：加协议时那里一行都不用改。
   * `checked` 是普通值而不是 ref —— 调用方在渲染时读一次即可，
   * 状态变化由 `config` 驱动重渲染。
   */
  lanSwitches: ComputedRef<
    Array<{
      key: string;
      label: string;
      desc: string;
      checked: boolean;
      toggle: (next: boolean) => void;
    }>
  >;
} {
  const dlna = useDlnaStore();
  const cast = useCastStore();
  const miplay = useMiPlayStore();

  /** 最近一次手动添加用的协议，用于提示语。 */
  const lastManual = ref<string | null>(null);

  const protocols: LanProtocol[] = [
    {
      key: 'miplay',
      label: 'MiPlay',
      desc: '小米电视与音箱的音频推送协议。本机音频由 WebCodecs 编码后主动推流到设备，不经过 CDN。关闭后不再扫描 8899 端口。',
      get enabled() {
        return miplay.enabled;
      },
      get devices() {
        return miplay.renderers;
      },
      get localAddresses() {
        return miplay.localAddresses;
      },
      get scanning() {
        return miplay.scanning;
      },
      get scanned() {
        return miplay.scanned;
      },
      get error() {
        return miplay.error;
      },
      get activeId() {
        return miplay.activeId;
      },
      get activeState() {
        const id = miplay.activeId;
        const st = id ? miplay.statuses[id] ?? null : null;
        if (!st) return null;
        // phase → LanPlaybackState.state
        let state = 'NO_MEDIA_PRESENT';
        if (st.phase === 'streaming') state = 'PLAYING';
        else if (st.phase === 'paused') state = 'PAUSED_PLAYBACK';
        else if (['connecting', 'bootstrapping', 'preparing', 'waiting_reverse', 'rtsp_handshake'].includes(st.phase)) state = 'TRANSITIONING';
        else if (['stopped', 'error'].includes(st.phase)) state = 'STOPPED';
        return { state, positionSeconds: st.positionSeconds ?? 0, durationSeconds: st.durationSeconds ?? 0 };
      },
      card: MiPlayDeviceCard,
      setEnabled: (next) => miplay.setEnabled(next),
      scan: () => miplay.scan(),
      ensureScanned: () => miplay.ensureScanned(),
      addManually: (text) => miplay.addByAddress(text),
      dispose: () => miplay.dispose(),
      manualHint: '设备 IP，例如 192.168.50.218（端口 8899）',
      /*
       * MiPlay 的 match 只认显式带 8899 的。
       * 纯 IP 不带端口优先给 Cast（它能扫所有设备），Cast 关了会 fallback 到这里。
       */
      match: (text) => /^\d{1,3}(\.\d{1,3}){3}:8899$/.test(text),
    },
    {
      key: 'dlna',
      label: 'DLNA',
      desc: '电视、音箱最常用的一套协议。关闭后不再扫描局域网里的 DLNA 设备，已投放的会停止。',
      get enabled() {
        return dlna.enabled;
      },
      get devices() {
        return dlna.renderers;
      },
      get localAddresses() {
        return dlna.localAddresses;
      },
      get scanning() {
        return dlna.scanning;
      },
      get scanned() {
        return dlna.scanned;
      },
      get error() {
        return dlna.error;
      },
      get activeId() {
        return dlna.activeId;
      },
      get activeState() {
        const id = dlna.activeId;
        return id ? (dlna.nowPlaying[id] ?? null) : null;
      },
      card: DlnaDeviceCard,
      setEnabled: (next) => dlna.setEnabled(next),
      scan: () => dlna.scan(),
      ensureScanned: () => dlna.ensureScanned(),
      addManually: (text) => dlna.addByLocation(text),
      dispose: () => dlna.dispose(),
      manualHint: '设备描述地址，例如 192.168.50.218:49152 或 http://…/description.xml',
      /*
       * DLNA 认两种：带协议头的完整地址，或「IP:端口」。
       * 但 `:8009` 要排除——那是 Cast 的默认端口，交给 Cast 更准。
       */
      match: (text) =>
        /^https?:\/\//i.test(text) || (/^\d{1,3}(\.\d{1,3}){3}:\d+/i.test(text) && !text.endsWith(':8009')),
    },
    {
      key: 'cast',
      label: 'Google Cast',
      desc: 'Chromecast、Android TV、带 Cast 的音箱。走 TLS 长连接控制，音频同样由设备自己直连 CDN 取，不占服务器带宽。',
      get enabled() {
        return cast.enabled;
      },
      get devices() {
        return cast.renderers;
      },
      get localAddresses() {
        return cast.localAddresses;
      },
      get scanning() {
        return cast.scanning;
      },
      get scanned() {
        return cast.scanned;
      },
      get error() {
        return cast.error;
      },
      get activeId() {
        return cast.activeId;
      },
      get activeState() {
        const id = cast.activeId;
        return id ? (cast.statuses[id] ?? null) : null;
      },
      card: CastDeviceCard,
      setEnabled: (next) => cast.setEnabled(next),
      scan: () => cast.scan(),
      ensureScanned: () => cast.ensureScanned(),
      addManually: (text) => cast.addByAddress(text),
      dispose: () => cast.dispose(),
      manualHint: '设备地址，例如 192.168.50.218（端口缺省 8009）',
      /*
       * Cast 的地址是纯 IP，可选带端口；但 `:8009` 是它的默认端口，
       * 而 DLNA 的描述地址端口通常不固定（49152 之类）。
       * 所以带 8009 的归 Cast，其余带端口的归 DLNA。
       */
      match: (text) => CAST_ADDRESS.test(text) && (!text.includes(':') || text.endsWith(':8009')),
    },
  ];

  const active = computed(() => protocols.filter((item) => item.enabled));

  const anyEnabled = computed(() => active.value.length > 0);
  const anyScanning = computed(() => active.value.some((item) => item.scanning));
  const totalDevices = computed(() =>
    active.value.reduce((sum, item) => sum + item.devices.length, 0),
  );
  const playingCount = computed(
    () => active.value.filter((item) => item.activeState?.state === 'PLAYING').length,
  );

  const localAddresses = computed(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const protocol of active.value) {
      for (const item of protocol.localAddresses) {
        if (seen.has(item.address)) continue;
        seen.add(item.address);
        out.push(item.address);
      }
    }
    return out;
  });

  const castingProtocol = computed(
    () => protocols.find((item) => item.activeId !== null) ?? null,
  );

  /**
   * 协议层错误汇总。
   *
   * 只报已启用协议的错误：关掉的协议即使有残留错误也不该打扰用户。
   */
  const errorText = computed(() => {
    const messages = active.value
      .map((protocol) => protocol.error)
      .filter((message) => message.length > 0);
    return messages.join('；');
  });

  /**
   * 并发扫所有已启用的协议。
   *
   * 不能串行：SSDP 3 秒 + mDNS 2.5 秒，串起来要等 5.5 秒，
   * 用户会以为按钮没反应。协议越多差距越明显。
   */
  async function scanAll(): Promise<void> {
    await Promise.all(active.value.map((item) => item.scan()));
  }

  /**
   * 离开页面时停掉所有协议的轮询。
   *
   * 遍历全部协议而不是只遍历已启用的：刚好在离开时被关掉的那个
   * 也可能还挂着定时器。
   */
  function disposeAll(): void {
    for (const protocol of protocols) protocol.dispose();
  }

  /**
   * 手动添加：找第一个匹配的已启用协议。
   *
   * 顺序**不影响正确性**，因为各协议的 `match` 规则互相排斥：
   * `:8009` 被 Cast 认领、DLNA 的规则里显式排除了它。但加新协议时
   * 要注意别让两条规则重叠——一旦重叠，就会由数组顺序决定，
   * 那种隐式行为很难排查。写 `match` 时尽量带上互斥的排除条件。
   *
   * 都不匹配时交给第一个已启用的协议——用户可能填了非常规地址，
   * 与其直接拒绝，不如让具体协议去报它的错误，信息更准确。
   */
  async function addManually(text: string): Promise<boolean> {
    const pool = active.value;
    if (pool.length === 0) return false;

    const target = pool.find((item) => item.match(text)) ?? pool[0];
    lastManual.value = target.key;
    return target.addManually(text);
  }

  /** 提示语：只开一个协议时说清楚该填什么；开多个时列出两种格式。 */
  const manualHint = computed(() => {
    const pool = active.value;
    if (pool.length === 0) return '先在设置里启用一套局域网协议';
    if (pool.length === 1) return pool[0].manualHint;

    const picked = lastManual.value
      ? pool.find((item) => item.key === lastManual.value)
      : undefined;
    if (picked) return picked.manualHint;
    return pool.map((item) => `${item.label}：${item.manualHint}`).join('；');
  });

  /**
   * 设置页的开关列表。
   *
   * 由注册表生成，设置页只负责渲染：加协议时那里一行都不用改。
   * 没有传 `readFlag` / `writeFlag` 时返回空数组——设备页不需要它。
   */
  const lanSwitches = computed(() => {
    const read = options.readFlag;
    const write = options.writeFlag;
    if (!read || !write) return [];
    return protocols.map((protocol) => ({
      key: protocol.key,
      label: protocol.label,
      desc: protocol.desc,
      checked: read(protocol.key),
      toggle: (next: boolean) => write(protocol.key, next),
    }));
  });

  return {
    protocols,
    anyEnabled,
    anyScanning,
    totalDevices,
    playingCount,
    localAddresses,
    castingProtocol,
    errorText,
    scanAll,
    disposeAll,
    addManually,
    manualHint,
    lanSwitches,
  };
}
