import { ref } from 'vue';

/**
 * 局域网设备的状态轮询。
 *
 * 两个 store 原本各写了一份 `startPolling` / `stopPolling` / `pollFailures`，
 * 只有间隔、失败阈值和「重复 start 时要不要重设相位」不同。抽出来后，
 * 协议差异只剩「一轮里做什么」。
 *
 * 设计要点：
 *
 * - **失败计数按设备分开**：一台电视断电不该连累另一台正常的音箱跟着停表。
 *   早期是全局一个计数，多设备同时投放后就会出现「掉了一台，全部不刷新」；
 * - **`targets()` 返回空数组时跳过这一轮**，而不是停表：投放可能被退出，
 *   但用户马上又会投一台，停表会让下一次投送没有状态更新；
 * - **重复 start 的语义由 `restartOnStart` 决定**，两个协议的原有行为不同，
 *   不能想当然统一。
 */
export interface LanPoller {
  /** 开始轮询。 */
  start: () => void;
  /** 停止轮询。 */
  stop: () => void;
  /** 记一次成功：把该设备的失败计数清零。 */
  succeed: (id: string) => void;
  /** 记一次失败：到达阈值就把该设备移出轮询。 */
  fail: (id: string) => void;
  /** 当前是否在轮询。 */
  readonly active: boolean;
}

export interface LanPollerOptions {
  intervalMs: number;
  /** 连续失败这么多次就不再问这台设备。 */
  maxFailures: number;
  /**
   * 已经在轮询时再调 `start()` 要不要重设相位。
   *
   * DLNA 用 `false`：它每次投送前都会先 `refresh` 一次，表已经跑起来了，
   * 重设相位只会把下一次读状态推后一整轮。
   * Cast 用 `true`：它的状态是设备推过来的，重投一首后立刻重设相位，
   * 能让第一次读更早发生。
   *
   * 这个差异是历史行为，统一成任何一边都会让其中一个协议多等或少等一轮。
   */
  restartOnStart: boolean;
  /** 每轮取一次要轮询的设备 id；返回空数组表示这轮跳过。 */
  targets: () => string[];
  /** 真正去读一次状态。内部自己吞异常并调 `fail()`。 */
  tick: (id: string) => Promise<void>;
  /** 一台设备被判定失联时通知调用方（用于清掉它的证据、提示用户）。 */
  onGiveUp?: (id: string) => void;
}

export function createLanPoller(options: LanPollerOptions): LanPoller {
  const { intervalMs, maxFailures, restartOnStart, targets, tick, onGiveUp } = options;
  let timer: ReturnType<typeof setInterval> | null = null;
  /**
   * 每台设备各自的失败计数。
   *
   * 用 Map 而不是一个数字：多设备同时投放时，掉线的往往只有一台
   * （电视休眠、音箱换网段），其余还在正常放。共用一个计数的话，
   * 那台的失败会把所有人都拖到阈值。
   */
  const failures = new Map<string, number>();

  function stop(): void {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
    failures.clear();
  }

  function start(): void {
    /*
     * 每次 start 都清零失败计数，不管 timer 之前在不在跑。
     *
     * 早期只在 `restartOnStart: true` 时才清（因为 DLNA 的 false 会直接 return），
     * 但多设备切换输出时 player 会重新调 startPolling，此时目标设备可能
     * 带着上一局的失败计数过来（比如刚好丢了一轮），不清的话它在新投放里
     * 前几轮会被 skip，表现成「换设备后状态迟迟不更新」。
     */
    failures.clear();
    if (timer !== null) {
      if (!restartOnStart) return;
      stop();
    }
    timer = setInterval(() => {
      for (const id of targets()) {
        if ((failures.get(id) ?? 0) >= maxFailures) continue;
        void tick(id);
      }
    }, intervalMs);
  }

  return {
    start,
    stop,
    succeed: (id: string) => {
      failures.delete(id);
    },
    fail: (id: string) => {
      const next = (failures.get(id) ?? 0) + 1;
      failures.set(id, next);
      /*
       * 到阈值只通知一次：轮询每 1.5 秒还会再来，每次都通知的话
       * 用户会连续收到一串「设备失去响应」。
       *
       * 而且只摘掉这一台，不动别的设备——停表只能停掉整张表，
       * 那会让还活着的设备一起失去状态更新。
       */
      if (next === maxFailures) onGiveUp?.(id);
    },
    get active() {
      return timer !== null;
    },
  };
}

/**
 * 「首次进页面扫一次，之后只做后台刷新」。
 *
 * 两个 store 的实现逐字相同，直接共用。
 */
export function createScanGate(scanned: { value: boolean }, scan: () => Promise<void>) {
  return async function ensureScanned(): Promise<void> {
    if (scanned.value) {
      // 后台刷新一次：设备可能刚上线。
      void scan();
      return;
    }
    await scan();
  };
}

/** 一次扫描的通用状态。三个 ref 在两个 store 里的语义完全一致。 */
export function useScanState() {
  const scanning = ref(false);
  const scanned = ref(false);
  const error = ref('');
  return { scanning, scanned, error };
}
