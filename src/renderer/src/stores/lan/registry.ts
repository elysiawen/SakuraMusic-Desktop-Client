import type { Component } from 'vue';
import { computed, ref, type ComputedRef } from 'vue';
import type { DesktopConfig, MiPlayRenderer } from '@shared/ipc';
import type { UnifiedTrack } from '@/api/types';
import DlnaDeviceCard from '@/components/lan/DlnaDeviceCard.vue';
import MiPlayDeviceCard from '@/components/lan/MiPlayDeviceCard.vue';
import { useDlnaStore } from '@/stores/lan/dlna';
import { useMiPlayStore } from '@/stores/lan/miplay';

/**
 * 局域网投放的协议注册表。
 *
 * 为什么要有这一层：设备页原先到处是 `dlna.xxx || miplay.xxx` 这种手写合并，
 * 加第三个协议时必然漏掉某一处（实际就漏了「局域网栏可见性」，
 * 导致只开某一个协议时整栏不出现）。这里把「一个协议要提供什么」定成契约，
 * 视图只遍历列表，不再认识任何具体协议。
 *
 * 加新协议（比如 AirPlay）只需要三步：
 * 1. 写 `stores/lan/airplay.ts`，对外暴露这里约定的字段；
 * 2. 写卡片组件；
 * 3. 在下面的 `buildProtocols()` 里加一项。
 * 视图、设置页的聚合逻辑都不用动。
 */

/** 播放状态的最小公共形状。DLNA 的 TransportState 与 MiPlay 的 phase 都已归一到这套词汇。 */
export interface LanPlaybackState {
  state: string;
  positionSeconds: number;
  durationSeconds: number;
}

/** 一台局域网设备。各协议的具体字段不同，视图只用到 id 与显示名。 */
export interface LanDevice {
  id: string;
  /** 协议层的名字。给用户看的那个可能还要过一道 `nameOf`。 */
  name: string;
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
  /**
   * 把本机当前这首投到这台设备，返回是否真的建起了会话。
   *
   * 局域网设备没有「放哪一首」这个概念 —— 它只是播放器的一个输出端，
   * 所以投送前必须先让这首成为 `player.current`（见 `useCastTargets`）。
   */
  castCurrent: (id: string) => Promise<boolean>;
  /**
   * 独立播一首：设备只放这一首，**不接管本机播放器**。
   *
   * 两个协议都实现了，但方式不同：
   *
   * - **DLNA**：把地址交给设备，它自己拉流，天然互不干扰；
   * - **妙播**：本机编码推流，但管线是「拿一个地址整首解码再编码」，
   *   不依赖 `<audio>` 正在放什么，所以同样能只推这一首 —— 协调层进
   *   `standalone` 模式，源、起点、元数据全部改从会话里取。
   *
   * 留空的协议会退回「接管播放器」（`castCurrent`）。
   */
  castTrack?: (id: string, track: UnifiedTrack) => Promise<boolean>;
  /**
   * 设备在菜单里显示的名字。
   *
   * 和 `device.name` 不总是一回事：MiPlay 的 mDNS 名是 `SoundFlow-Pad`
   * 这种协议层标识，用户认得的是米家里起的「客厅电视」。
   */
  nameOf: (device: LanDevice) => string;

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
   * 所以**规则更严格的协议要排在前面**——MiPlay 只认 8899 端口，
   * DLNA 认协议头或路径的地址，顺序反了就 IP 走错。
   */
  match: (text: string) => boolean;
}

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
  /**
   * 按配置启用协议，并把已启用的扫一轮。
   *
   * 设备页挂载时调，「投送到设备」菜单展开时也调 —— 两处必须走同一套，
   * 否则菜单里会出现「设置里明明开着、却一台设备都列不出来」。
   * 重复调用是安全的：开关幂等，`ensureScanned` 扫过就跳过。
   */
  loadFromConfig: () => Promise<void>;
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
      /*
       * 妙播的 `castCurrent` 不返回结果，只负责发起：握手要两三秒，中途
       * 任何一步失败它自己会弹提示。这里用 `activeIds` 判断会话有没有真建起来，
       * 好让调用方拿到一个和 DLNA 一致的布尔值。
       */
      castCurrent: async (id) => {
        await miplay.castCurrent(id);
        return miplay.activeIds.includes(id);
      },
      /*
       * 妙播也能「独立播一首」：管线拿一个地址自己 fetch + 解码编码推流，
       * 不依赖本机 `<audio>` 在放什么（见 `useMiPlayCapture` 开头）。
       * 只是协调层要进 standalone 模式，别的地方不能顺手改。
       */
      castTrack: (id, track) => miplay.castStandalone(id, track),
      nameOf: (device) => {
        const renderer = device as MiPlayRenderer;
        // 端口扫描兜底时名字就是 IP，当名字用没有意义。
        const isIpLike = /^\d{1,3}(\.\d{1,3}){3}$/.test(renderer.name);
        return (
          renderer.miName || (isIpLike ? '' : renderer.name) || renderer.model || renderer.host
        );
      },
      setEnabled: (next) => miplay.setEnabled(next),
      scan: () => miplay.scan(),
      ensureScanned: () => miplay.ensureScanned(),
      addManually: (text) => miplay.addByAddress(text),
      dispose: () => miplay.dispose(),
      manualHint: '设备 IP，例如 192.168.50.218（端口 8899）',
      /*
       * MiPlay 的 match 只认显式带 8899 的。
       * MiPlay 只认带 8899 端口的地址，其余 IP 形式都归 DLNA。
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
      castCurrent: (id) => dlna.castCurrent(id),
      /*
       * DLNA 是设备自己拉流，所以能做到「只放这一首、不接管播放器」。
       * 妙播那边没这一项 —— 它是本机编码推流，音频必须由播放器供。
       */
      castTrack: (id, track) => dlna.castStandalone(id, track),
      nameOf: (device) => device.name || device.id,
      setEnabled: (next) => dlna.setEnabled(next),
      scan: () => dlna.scan(),
      ensureScanned: () => dlna.ensureScanned(),
      addManually: (text) => dlna.addByLocation(text),
      dispose: () => dlna.dispose(),
      manualHint: '设备描述地址，例如 192.168.50.218:49152 或 http://…/description.xml',
      /*
       * DLNA 认两种：带协议头的完整地址，或「IP:端口」。
       */
      match: (text) =>
        /^https?:\/\//i.test(text) || /^\d{1,3}(\.\d{1,3}){3}:\d+/i.test(text),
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

  async function loadFromConfig(): Promise<void> {
    const config = await window.sakura.getConfig().catch(() => null);
    for (const protocol of protocols) {
      // 配置字段按 `<key>Enabled` 约定命名，加协议时这里一行都不用改。
      const flag = config?.[`${protocol.key}Enabled` as keyof DesktopConfig] === true;
      protocol.setEnabled(flag);
    }
    // 各协议并发扫，互不等待：任一超时不该拖住其它。
    await Promise.all(active.value.map((item) => item.ensureScanned()));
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
   * 顺序**会影响正确性**：各协议的 match 互斥，先匹配到的先认领。
   * 加新协议时要确认它的规则不会和已有的重叠，否则顺序反了就走错协议。
   * 规则越严格的越该排在前面，模糊的放后面兜底。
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
    loadFromConfig,
    disposeAll,
    addManually,
    manualHint,
    lanSwitches,
  };
}
