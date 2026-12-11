import { computed } from 'vue';
import { usePlayerStore } from '@/stores/player';
import { useDlnaStore } from '@/stores/lan/dlna';
import { useMiPlayStore } from '@/stores/lan/miplay';
import { isGroupOutput } from '@/stores/lan/fanout';

/**
 * 「现在有哪些设备在放，以及它们是怎么在放」。
 *
 * ## 为什么需要这一层
 *
 * 投送有两条语义完全不同的路，状态分别记在两个地方：
 *
 * - **跟随**（设备页点「投放」）：设备成为本机播放器的输出端，
 *   状态在 `player.remote`（`RemoteOutput` / `GroupOutput`）。
 * - **单次**（曲目右键「投送到设备」）：设备只放这一首，播放器不参与，
 *   状态在各协议自己的 store 里（`dlna.activeIds` / `miplay.activeIds`）。
 *
 * 结果就是顶栏那颗胶囊只看得见「跟随」，单次投送在界面上完全隐形 ——
 * 用户投完一首歌，除了设备卡片上多一条进度条之外没有任何提示，
 * 也找不到「退出投送」的入口。
 *
 * 这里把两条路合成一份清单，胶囊只认这份清单，不再自己拼。
 * 加新协议时只要在下面补一段 `activeIds` 的收集。
 */

/** 设备是在「跟着本机放」还是「只放投过来的那一首」。 */
export type CastMode = 'follow' | 'single';

export interface CastSession {
  /** 列表 key：`follow:<id>` / `single:<protocol>:<id>`。 */
  key: string;
  /** 设备 id。 */
  id: string;
  /** 设备显示名。 */
  label: string;
  mode: CastMode;
  /** 协议名，做下拉里的副标题（`DLNA` / `妙播` / 空）。 */
  source: string;
  /** 单次投送时设备正在放的那一首；跟随模式为空串。 */
  title: string;
}

export function useCastSessions() {
  const player = usePlayerStore();
  const dlna = useDlnaStore();
  const miplay = useMiPlayStore();

  /** 正在跟随本机播放的设备 id（含多设备合成的整组）。 */
  const followIds = computed<readonly string[]>(() => player.remote?.targets ?? []);

  /**
   * 按 id 找设备名。
   *
   * 跟随模式优先问 `player.remote`：多设备时它是 `GroupOutput`，
   * 每台子输出自带名字（还带协议前缀），比从协议 store 里翻更准。
   */
  function labelOf(id: string): string {
    const output = player.remote;
    if (output) {
      if (isGroupOutput(output)) {
        const child = output.children.find((item) => item.id === id);
        if (child) return child.label;
      } else if (output.targets.includes(id)) {
        return output.label;
      }
    }
    const dlnaDevice = dlna.renderers.find((item) => item.id === id);
    if (dlnaDevice) return dlnaDevice.name;
    const miDevice = miplay.renderers.find((item) => item.id === id);
    if (miDevice) return miDevice.miName || miDevice.name || miDevice.host;
    return id;
  }

  /** 这台设备属于哪个协议，用来给下拉做副标题。 */
  function sourceOf(id: string): string {
    if (dlna.renderers.some((item) => item.id === id)) return 'DLNA';
    if (miplay.renderers.some((item) => item.id === id)) return '妙播';
    return '';
  }

  /**
   * 全部投送会话。
   *
   * 顺序有意为之：跟随在前、单次在后。跟随是本机播放的延伸（底栏在控），
   * 单次是旁路，读起来「主 → 次」更顺。
   */
  const sessions = computed<CastSession[]>(() => {
    const list: CastSession[] = [];
    const follow = followIds.value;

    for (const id of follow) {
      list.push({
        key: `follow:${id}`,
        id,
        label: labelOf(id),
        mode: 'follow',
        source: sourceOf(id),
        title: '',
      });
    }

    /*
     * 单次的判定是「在这台协议的 activeIds 里，但不在 player.remote 里」。
     *
     * 不能只看 `standalone` 标记：妙播的标记只覆盖一台，而 DLNA 根本没有
     * 独立标记（它靠 `player.remote` 有没有这台来区分）。用集合差最稳，
     * 而且天然兼容「一边跟随、一边单次」的混合场景。
     */
    for (const id of dlna.activeIds) {
      if (follow.includes(id)) continue;
      list.push({
        key: `single:dlna:${id}`,
        id,
        label: labelOf(id),
        mode: 'single',
        source: 'DLNA',
        // 按设备取：同一时间可能有另一台在跟随本机，全局那个是它的。
        title: dlna.castingTrackOf(id)?.title ?? '',
      });
    }

    for (const id of miplay.activeIds) {
      if (follow.includes(id)) continue;
      list.push({
        key: `single:miplay:${id}`,
        id,
        label: labelOf(id),
        mode: 'single',
        source: '妙播',
        title: miplay.standalone?.track.title ?? '',
      });
    }

    return list;
  });

  const followSessions = computed(() => sessions.value.filter((item) => item.mode === 'follow'));
  const singleSessions = computed(() => sessions.value.filter((item) => item.mode === 'single'));

  /**
   * 断开一台。
   *
   * 按「它现在在哪儿」路由，而不是看传进来的 `mode`：调用方可能只有 id
   * （弹窗发回来的命令就是这样），而且设备掉线重连后 id 的归属可能已经变了。
   */
  async function release(id: string): Promise<void> {
    if (followIds.value.includes(id)) {
      await player.removeRemoteTarget(id);
      return;
    }
    if (dlna.activeIds.includes(id)) {
      await dlna.release(id);
      return;
    }
    if (miplay.activeIds.includes(id)) {
      await miplay.release(id);
    }
  }

  /**
   * 全部断开：跟随交回本机，单次停掉设备。
   *
   * 语义差别要保留 —— `detachRemote(true)` 是「声音收回本机继续放」，
   * 而单次投送本来就没占本机，收回来只需要让设备停下。
   */
  async function releaseAll(): Promise<void> {
    const singles = [...singleSessions.value];
    if (followIds.value.length > 0) await player.detachRemote(true);
    await Promise.all(singles.map((item) => release(item.id)));
  }

  return { sessions, followSessions, singleSessions, followIds, release, releaseAll };
}
