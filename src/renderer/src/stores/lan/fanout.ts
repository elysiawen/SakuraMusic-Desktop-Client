import type { UnifiedTrack } from '@/api/types';
import type { RemoteOutput, RemoteStatus } from './output';

/**
 * 把多台设备合成**一个**远端输出。
 *
 * 为什么是这个形状：`player` 只认 `RemoteOutput` 这一个接口，它负责
 * 「播什么、第几首、循环还是随机」。要让同一首歌同时从三台设备出来，
 * 最省事也最不容易出错的做法不是改 `player` 去理解「多设备」，
 * 而是在它下面插一层——对 `player` 来说，这层就是「一台设备」，
 * 只不过声音从几个喇叭出来。
 *
 * 这样带来的好处很实际：
 *
 * - 切歌、暂停、进度、音量、单曲循环、队列播完自动停，全部沿用原有逻辑，
 *   一行都不用改，也不会出现「单设备路径修好了、多设备路径没修」的分叉；
 * - 播完判定仍然由每台设备各自攒证据（`lan/evidence.ts`），这里只做汇总；
 * - 掉一台设备不会让整组停住：只要还有一台在正常放，就继续放。
 *
 * 这一组是**可变**的：用户在另一台设备上再点一次「投放」，就是把那台加进来
 * （`add`），已经在放的设备不受影响。所以没有「多选模式」这种东西。
 */

/** 子设备里「还在推进」的状态。暂停不算——暂停时本来就没人往前走。 */
const RUNNING_STATES = new Set(['PLAYING', 'TRANSITIONING']);

/**
 * 汇总多台设备的状态。
 *
 * 取值的取舍都是为了「进度条别乱跳」：
 *
 * - 进度取**最远**的那台：几台设备同时起播本来就会差几百毫秒，
 *   取平均会让指针比实际听感慢，取最远的看起来最自然；
 * - 时长取**最大**：某台设备报 0（播完后归零、或不支持上报时长）时，
 *   不能被它拖成 0/0；
 * - `playing` 取**任一**：只要还有一台在响，界面就该显示「播放中」，
 *   否则用户会以为整组停了。
 */
function mergeStatus(states: RemoteStatus[]): RemoteStatus | null {
  if (states.length === 0) return null;

  const position = states.reduce((max, item) => Math.max(max, item.position), 0);
  const duration = states.reduce((max, item) => Math.max(max, item.duration), 0);
  const playing = states.some((item) => item.playing);
  const hasMedia = states.some((item) => item.hasMedia);

  /*
   * 状态词汇按「最能说明问题」的顺序挑：有人在放就是播放中；
   * 否则只要有一台停在暂停态，用户看到的就是「已暂停」（他刚按的）；
   * 再否则才退回第一台报的词。
   */
  const state =
    states.find((item) => item.state === 'PLAYING')?.state ??
    states.find((item) => item.state === 'PAUSED_PLAYBACK')?.state ??
    states[0]?.state;

  return { playing, position, duration, hasMedia, state };
}

/** 可变的设备组。对 `player` 来说它就是一个 `RemoteOutput`。 */
export interface GroupOutput extends RemoteOutput {
  /** 当前组里的设备（按加入顺序）。 */
  readonly children: readonly RemoteOutput[];
  /**
   * 加一台进来。
   *
   * 已经在组里时返回 false——调用方据此决定是「新设备」还是「重推这一台」。
   */
  add: (child: RemoteOutput) => boolean;
  /** 从组里摘掉一台。**不会**停那台设备，停由调用方负责。 */
  remove: (id: string) => boolean;
  has: (id: string) => boolean;
}

/** 判断一个远端输出是不是可变设备组。 */
export function isGroupOutput(output: RemoteOutput): output is GroupOutput {
  return typeof (output as GroupOutput).add === 'function';
}

export interface FanoutOptions {
  /**
   * 一台设备彻底失去响应时的回调。
   *
   * 不在这里自作主张把它移出组：那是协议层（store）的职责，
   * 它才知道该清哪些证据、该不该提示用户。
   */
  onChildLost?: (id: string, silent?: boolean) => void;
}

export function createFanoutOutput(
  initial: RemoteOutput[],
  options: FanoutOptions = {},
): GroupOutput {
  if (initial.length === 0) throw new Error('至少要有一台设备');

  const { onChildLost } = options;

  /** 当前组里的设备。可变：用户随时可能再投一台进来。 */
  const children: RemoteOutput[] = [...initial];

  /** 每台设备是否已经被 `release` 过，避免重复下发停止指令。 */
  let released = false;

  /**
   * 还在生效的子设备。
   *
   * 只看 `alive === false`：协议层已经把它从投放集合里摘掉（用户退出、
   * 设备断开、或者失败到阈值被 `onGiveUp` 移除）。这类设备的 `status()`
   * 还能读出最后一帧的 `PLAYING`，不排除掉就会永远等不到切歌。
   *
   * **这里不查 `lost`。** 曾经有一个 `lost` Set 参与过滤，但它只有
   * `has` / `delete`、从来没有 `add`——等于永远为空，是死代码。
   * 「断开」的真实来源是各协议 store 的 `lostIds`（通过 `child.lost`
   * 读到）和 `alive`，不在这里另存一份。
   */
  function alive(): RemoteOutput[] {
    return children.filter((item) => item.alive !== false);
  }

  /** 广播一个动作，忽略单台的失败——一台掉线不该打断其余设备。 */
  async function broadcast(action: (child: RemoteOutput) => Promise<void>): Promise<void> {
    await Promise.all(
      alive().map(async (child) => {
        try {
          await action(child);
        } catch {
          // 单台失败不影响其它设备；是否掉线由轮询的失败计数判定。
        }
      }),
    );
  }

  return {
    /*
     * 合成 id 用于「还是不是同一个输出」的比较。带上当前全部子设备 id，
     * 这样组里增减设备后能被识别成不同的组合。
     */
    get id(): string {
      return `fanout:${children.map((item) => item.id).join('+')}`;
    },

    /**
     * 给人看的名字。
     *
     * 动态算而不是建组时定死：用户随时可能再加一台，名字要跟着变
     * （底栏那个「正在 X 上播放」的 chip 读的就是它）。
     */
    get label(): string {
      const list = alive();
      if (list.length === 0) return '设备';
      if (list.length === 1) return list[0].label;
      return list.map((item) => item.label).join(' + ');
    },

    get targets(): readonly string[] {
      return children.map((item) => item.id);
    },

    get children(): readonly RemoteOutput[] {
      return children;
    },

    add(child: RemoteOutput): boolean {
      if (children.some((item) => item.id === child.id)) return false;
      children.push(child);
      // 组被复活过（理论上不该发生）：清掉 release 标记，让退出投放仍然有效。
      released = false;
      return true;
    },

    remove(id: string): boolean {
      const index = children.findIndex((item) => item.id === id);
      if (index < 0) return false;
      children.splice(index, 1);
      // 手动摘掉也通知 store，让它同步清 activeIds、停轮询这台。
      // silent=true：这是用户主动操作，不是设备掉线，不要弹「没有响应」toast。
      onChildLost?.(id, true);
      return true;
    },

    has(id: string): boolean {
      return children.some((item) => item.id === id);
    },

    async playTrack(track: UnifiedTrack, startSeconds: number): Promise<boolean> {
      /*
       * 并发推，不等谁：串行推三台要等三次 SetAVTransportURI 往返，
       * 用户按下播放后要愣一两秒才听到声音，而且后推的设备天然更晚起播，
       * 组内同步会更差。
       */
      const results = await Promise.all(
        alive().map(async (child) => {
          try {
            return await child.playTrack(track, startSeconds);
          } catch {
            return false;
          }
        }),
      );
      /*
       * 只要有一台推成功就算成功。
       *
       * 不能要求全部成功：组里有一台老电视解不了这个容器很常见，
       * 为此把整组判成失败、退回本机播放，等于让能放的两台也停了。
       */
      return results.some(Boolean);
    },

    pause: () => broadcast((child) => child.pause()),
    resume: () => broadcast((child) => child.resume()),
    seek: (seconds: number) => broadcast((child) => child.seek(seconds)),

    status(): RemoteStatus | null {
      const states = alive()
        .map((child) => child.status())
        .filter((item): item is RemoteStatus => item !== null);
      return mergeStatus(states);
    },

    /**
     * 读一次最新状态。
     *
     * 各协议的 store 自己已经在轮询（卡片要用那份数据），所以这里
     * 只是把结果汇总，不会再对设备发一轮请求。
     *
     * 只要有一台拿到有效数据就算这一轮成功：不能因为组里有一台
     * 掉线，就让 `player` 把整组判成「设备失去响应」并收回本机。
     *
     * ## 这里**不摘设备**
     *
     * 曾经写成 `if (!fresh) onChildLost(child.id)`，那是错的：
     *
     * `child.refresh()` 返回 false 只代表「这一轮没读到状态」，
     * 而刚投送完的设备本来就会有一小段时间读不到——它还在
     * `SetAVTransportURI` 的过渡期，`GetPositionInfo` 会回 Fault
     * 或者返回空。这时立刻摘掉它，用户看到的就是
     * **「一台在放，另一台投了但不在放」**，而且它再也不会被
     * 重新纳入广播。
     *
     * 真正的「掉线」判定在协议层：各 store 有自己的失败计数
     * （`MAX_POLL_FAILURES`，连续 5 次、约 7.5 秒），到阈值才摘。
     * 这一层没有计数，就不该替协议层做决定。
     */
    async refresh(): Promise<boolean> {
      const results = await Promise.all(
        alive().map(async (child) => {
          try {
            return await child.refresh();
          } catch {
            // 单台抛异常：这一轮算它没读到，但不动它的成员资格。
            return false;
          }
        }),
      );
      return results.some(Boolean);
    },

    /**
     * 这一组是不是「这首已经放完了」。
     *
     * 判定条件是**两件事同时成立**：
     *
     * 1. 至少有一台真的放完了（`stopped` 由各设备自己攒证据判定）；
     * 2. 没有任何一台还在放。
     *
     * 为什么不要求「全部放完」：组里只要有一台设备投过去就没起来
     * （容器不支持、被别的 App 抢了画面），它的 `stopped` 永远是 false，
     * 那样整组就永远等不到切歌——表现就是「卡在最后一首上」，
     * 正是单设备版本修掉的那个毛病，换个形式又回来了。
     *
     * 为什么不只看第一台：几台设备播完的时刻会差几秒，抢跑的那台
     * 一报完就切歌，另一台会跟着被重新推流，听感上是「突然从头开始」。
     * 等还在放的那台也停下来再切，组内才是齐的。
     */
      get stopped(): boolean {
      const running = alive();
      if (running.length === 0) return false;

      const anyEnded = running.some((child) => child.stopped);
      if (!anyEnded) return false;

      /*
       * 还有设备在播 / 在缓冲：等它，别抢跑。
       *
       * 但**已经自己判定播完的那台不算「还在放」**。少了这个排除，
       * 一台设备报完 `stopped`、状态词却还停在 `TRANSITIONING`（曲末收尾
       * 的常见状态）时，它会被算成「还在缓冲」，整组于是永远等下去——
       * 表现就是多设备投放时「有时候不切下一首」，而且换一台设备就好。
       */
      const stillPlaying = running.some((child) => {
        if (child.stopped) return false;
        const state = child.status()?.state;
        return state !== undefined && RUNNING_STATES.has(state);
      });
      return !stillPlaying;
    },

    /**
     * 组里**所有**设备都断开了。
     *
     * 只要还有一台活着就不算 lost：多设备投放时断一台，
     * 剩下那台继续放是合理的（`alive()` 已经把它滤掉，
     * 这里看的是「还有没有人」）。
     *
     * 全断了就没有「往哪投」了，播放器应当退出投放而不是切歌。
     */
    get lost(): boolean {
      const running = alive();
      if (running.length === 0) return true;
      return running.every((child) => child.lost === true);
    },

    setVolume: (level: number) => broadcast((child) => child.setVolume(level)),
    setMuted: (mute: boolean) => broadcast((child) => child.setMuted(mute)),

    get volume(): number | null {
      /*
       * 取第一台读得到的音量。
       *
       * 各设备音量本来就可能不同（电视 30、音箱 60），而控制条只有一个
       * 数字。取最小值会让滑杆显得「调不上去」，取最大值又会让安静的那台
       * 看起来已经很大声。用第一台最不意外。
       *
       * 注意：投放**不会**把本机音量广播给设备（每台的音量是用户按房间
       * 环境单独调的），所以这里读到的是那台设备自己的值。用户拖滑杆时
       * `setVolume` 会广播给全部设备——那是主动指令，是有意为之。
       */
      for (const child of alive()) {
        const value = child.volume;
        if (value !== null) return value;
      }
      return null;
    },

    get muted(): boolean {
      // 全部静音才算静音：只要有一台还在响，图标就不该显示成静音。
      const values = alive().map((child) => child.muted);
      return values.length > 0 && values.every(Boolean);
    },

    async release(): Promise<void> {
      if (released) return;
      released = true;
      /*
       * 并发停：串行停三台要等三轮往返，用户点「退出投放」后
       * 电视还会继续响一两秒。
       */
      await broadcast((child) => child.release());
    },
  };
}
