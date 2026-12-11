import { computed, ref } from 'vue';
import type { UnifiedTrack } from '@/api/types';
import { useToast } from '@/composables/useToast';
import { useDevicesStore } from '@/stores/devices';
import { useLanProtocols, type LanDevice, type LanProtocol } from '@/stores/lan/registry';
import { usePlayerStore } from '@/stores/player';

/**
 * 「把这台设备放这首」的目标清单与投送动作。
 *
 * ## 三类设备，一个共同点：都不接管播放器
 *
 * - **Sakura 账号设备**：对方也是这个软件的客户端，走网关的 `transfer`
 *   指令，把「只有这一首」的队列交过去，它自己取流、自己出声。本机停。
 * - **DLNA 设备**：设备自己拉流，把这一首的地址单独交给它，播放器不参与。
 * - **小米妙播**：本机编码推流，但管线是「拿一个地址整首解码再编码」，
 *   不是从 `<audio>` 实时采集（见 `useMiPlayCapture` 开头），所以同样能
 *   只推这一首 —— 协调层进 standalone 模式：不静音本机、不跟播放器联动。
 *
 * 三者的结果一样：底栏还是本机自己的歌，设备卡片上出现它自己的进度条。
 *
 * 设备页的「投放」按钮走的是另一条路 —— **接管播放器**：设备成为播放器的
 * 输出端，底栏切到这首，切歌 / 暂停 / 进度都由底栏说了算。两条路刻意分开：
 * 设备页是「把播放交给它」，右键菜单是「让它在那边放这一首」。
 */

/** 一台可以投送的目标。两类设备在菜单里长得一样，差别收在 `kind` 里。 */
export interface CastTarget {
  /** 列表 key：`account:<deviceId>` / `<protocol>:<id>`。 */
  key: string;
  kind: 'account' | 'lan';
  id: string;
  name: string;
  /** 副标题：设备形态或协议名。 */
  hint: string;
  icon: string;
  /** 局域网目标才有。 */
  protocol?: LanProtocol;
}

/** 账号设备的形态 → 图标与文案，与设备页保持一致。 */
const KIND_META: Record<string, { icon: string; label: string }> = {
  windows: { icon: 'laptop', label: 'Windows' },
  android: { icon: 'phone', label: 'Android' },
  web: { icon: 'device', label: '网页端' },
};

/** 一组同源设备。菜单里组与组之间画一条横线。 */
export interface CastGroup {
  /** 组标识：`account` / `miplay` / `dlna`。 */
  key: string;
  targets: CastTarget[];
}

export function useCastTargets() {
  const devices = useDevicesStore();
  const player = usePlayerStore();
  const lan = useLanProtocols();
  const toast = useToast();

  /**
   * 正在投送的目标 key。
   *
   * 投送是个多步流程（建会话 / 握手要两三秒 / 等对方补报状态），期间
   * 再点一台会把两件事叠在一起：局域网这边播放器会被连续两次 `playTrack`
   * 打断，账号那边会连发两条 `transfer`。所以整体串行，只允许一件在途。
   */
  const busyKey = ref<string | null>(null);

  /** 局域网还在扫：菜单里显示「正在查找设备」，而不是「没有设备」。 */
  const loading = computed(() => lan.anyScanning.value);

  /** 有没有启用任何局域网协议。空清单时用它决定提示该说哪句话。 */
  const lanEnabled = computed(() => lan.anyEnabled.value);

  /**
   * 可投送的设备清单，**按来源分组**。
   *
   * 分组不是为了好看：这三类设备的语义差得很远（账号设备能跟随、能转队列；
   * 妙播要现场编码推流；DLNA 只是给个地址让设备自己拉），并排成一列时
   * 用户没法从「名字」看出点下去会发生什么。一条横线隔开，比加一列标签
   * 更省地方 —— 每行右侧的副标题（`Sakura` / `MiPlay` / `DLNA`）已经
   * 说明了它属于哪一组。
   *
   * 空组不出现：没扫到设备就不该留一条孤零零的分隔线。
   */
  const groups = computed<CastGroup[]>(() => {
    const list: CastGroup[] = [];

    // 账号设备取「在线的其它设备」——本机不在列表里，投给自己没有意义。
    const account = devices.onlineOthers.map<CastTarget>((device) => {
      const meta = KIND_META[device.kind] ?? { icon: 'device', label: '设备' };
      return {
        key: `account:${device.deviceId}`,
        kind: 'account',
        id: device.deviceId,
        name: device.name,
        hint: `${meta.label} · Sakura`,
        icon: meta.icon,
      };
    });
    if (account.length > 0) list.push({ key: 'account', targets: account });

    /*
     * 局域网按协议各成一组。只取已启用协议扫到的设备：没开协议却把
     * 设备列出来，点下去只会收到主进程的「已在设置里关闭」。
     */
    for (const protocol of lan.protocols) {
      if (!protocol.enabled) continue;
      const items = (protocol.devices as LanDevice[]).map<CastTarget>((device) => ({
        key: `${protocol.key}:${device.id}`,
        kind: 'lan',
        id: device.id,
        name: protocol.nameOf(device) || device.id,
        hint: protocol.label,
        icon: protocol.key === 'miplay' ? 'miplay' : 'cast',
        protocol,
      }));
      if (items.length > 0) list.push({ key: protocol.key, targets: items });
    }

    return list;
  });

  /** 设备总数：只用来区分「还在扫」和「真的一台都没有」。 */
  const count = computed(() => groups.value.reduce((sum, group) => sum + group.targets.length, 0));

  let initialized = false;

  /**
   * 展开菜单时调一次：按配置启用协议并扫一轮。
   *
   * 只做一次：设备列表是响应式的，扫完的结果会自己进来；每次 hover 都
   * 读一遍配置、发一轮组播，纯属浪费。扫描失败时不置位，下次展开还能重试；
   * 一个协议都没开时直接算完成 —— 没东西可扫。
   */
  async function refresh(): Promise<void> {
    if (initialized) return;
    await lan.loadFromConfig();
    initialized = !lan.anyEnabled.value || lan.protocols.some((protocol) => protocol.scanned);
  }

  /** 投送到某台设备。返回是否成功（调用方据此决定要不要收菜单）。 */
  async function cast(track: UnifiedTrack, target: CastTarget): Promise<boolean> {
    if (busyKey.value !== null) return false;
    busyKey.value = target.key;
    try {
      return target.kind === 'account'
        ? await castToAccount(track, target)
        : await castToLan(track, target);
    } finally {
      busyKey.value = null;
    }
  }

  /** 账号设备：把这一首交过去，对方从 0 开始放。 */
  async function castToAccount(track: UnifiedTrack, target: CastTarget): Promise<boolean> {
    const device = devices.devices.find((item) => item.deviceId === target.id);
    if (!device) {
      toast.error(`「${target.name}」已离线`);
      return false;
    }

    const result = await devices.castTrackTo(device, track);
    if (result === 'ok') {
      toast.success(`已投到「${target.name}」播放`);
      return true;
    }
    // 失败时 store 已经把这台恢复成本机播放了，这里只解释原因。
    toast.info(
      result === 'failed'
        ? '投送失败，已恢复本机播放'
        : `「${target.name}」没有响应，可能已离线`,
    );
    return false;
  }

  /**
   * 局域网设备：优先「独立播这一首」，协议做不到时才退回接管播放器。
   *
   * 两条路的差别用户看得见：
   *
   * - **独立播**（DLNA / 妙播）：设备只放这一首，本机播放器不参与。
   *   底栏还是本机自己的歌，设备卡片上出现它自己的进度条，两边互不干扰。
   *   这是曲目右键「投送到设备」想要的语义。
   * - **接管**（`castTrack` 为空的协议，目前没有）：只能先把这首铺到
   *   播放器上、再让设备接管输出，底栏会跟着切到这首。
   */
  async function castToLan(track: UnifiedTrack, target: CastTarget): Promise<boolean> {
    const protocol = target.protocol;
    if (!protocol) return false;

    if (protocol.castTrack) {
      /*
       * **不碰本机播放器。**
       *
       * 这里曾经有一句「投送前先 `player.pause()`」——那是投送还是「接管
       * 播放器」的年代留下的。那时设备成为播放器的输出端，本机的声音本来
       * 就转出去了，先停一下是顺手的事。
       *
       * 现在这条路是**独立播这一首**：设备自己拉流（DLNA）或者我们单独
       * 推一路流（妙播），和本机 `<audio>` 没有任何关系。暂停本机的结果是
       * 「右键投一首歌，自己的歌莫名停了，而且投送成功后不会自己恢复」——
       * 卡片上还写着「本机播放不受影响」，行为和文案对不上。
       *
       * 妙播那条路更明显：`castStandalone` 特意不静音本机，就是为了让
       * 用户自己的歌继续放；这里再暂停一次等于把那个设计抹掉了。
       */
      const ok = await protocol.castTrack(target.id, track);
      if (!ok) return false;
      toast.success(`已投到「${target.name}」播放`);
      return true;
    }

    /*
     * `playTrack` 会在队列里已经有这首时只挪指针、不重建队列，
     * 所以从歌单里右键投送时，投过去之后队列还是原来那张歌单。
     */
    await player.playTrack(track);

    /*
     * **`playTrack` 只装载和起播，不表达「要听」。**
     *
     * `intendsToPlay` 只在用户按播放 / 切歌时才置位，而 `attachRemote`
     * 正是拿它决定「挂上设备后要不要补一次 pause」。不补这一下，
     * 「先暂停、再投送」会得到一个挂上去就停住的设备 —— 用户点了投送，
     * 电视却一动不动。
     *
     * 装载失败（没有可用音源）时不碰它：那首根本没起来，再置一次意图
     * 只会让 `play()` 重试并再弹一条一模一样的错误。
     */
    if (!player.error) player.play();

    // 失败提示由各协议自己给（格式不支持、没地址、用户取消接管…），
    // 这里再弹一条只会变成两条意思差不多的话。
    if (!(await protocol.castCurrent(target.id))) return false;

    toast.success(`已投到「${target.name}」播放`);
    return true;
  }

  return { groups, count, loading, lanEnabled, busyKey, refresh, cast };
}
