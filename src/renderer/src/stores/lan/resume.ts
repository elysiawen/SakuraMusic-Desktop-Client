/**
 * 「投过去之后，从原来听到的地方接着放」。
 *
 * 为什么不能投完就 seek 一次了事：
 *
 * 两个协议都是「把 URL 交给设备，设备自己去拉」，`SetAVTransportURI` /
 * `LOAD` 返回成功**只代表设备收下了地址**，不代表它已经准备好定位。
 * 这时候发 Seek：
 *
 * - DLNA 电视多数回一个 `701 Transition not available` 之类的 Fault，
 *   或者干脆静默忽略——声音从 0 开始，用户听到的就是「从头放」；
 * - Cast 接收器在 `IDLE` → `BUFFERING` 之间收到 SEEK 会被丢弃。
 *
 * 所以续播必须是**带确认的重试**：投完之后反复读设备进度，直到它真的
 * 报出接近目标的进度为止；中途每一轮都补发一次 seek。设备一旦接受，
 * 进度就会跳到目标附近，这时停手。
 *
 * 这也顺带解决了「设备报的进度本来就是目标值」的情况——那种时候一轮就结束，
 * 不会白等。
 */

/** 一次续播要做的事。由各协议提供，判定逻辑共用。 */
export interface ResumeAttempt {
  /** 当前设备报的进度（秒）。读不到返回 null。 */
  position: () => Promise<number | null>;
  /** 下发一次定位。失败可以抛，外层会继续重试。 */
  seek: (seconds: number) => Promise<void>;
}

export interface ResumeOptions {
  /**
   * 每次尝试之间的间隔（毫秒）。
   *
   * 300ms 是「设备刚 LOAD 完、还没准备好」和「别让用户干等」之间的折中。
   * 电视从收下 URI 到真的能定位通常要 0.5–2 秒。
   */
  intervalMs?: number;
  /** 最多试多少轮。默认 6 轮 ≈ 2 秒出头。 */
  attempts?: number;
  /**
   * 进度离目标多近就算成功（秒）。
   *
   * 取 3 是因为设备上报的进度本来就有一两秒抖动，而且用户听到「从中间开始」
   * 也不会去数是不是差了两秒。要求太严会让本来已经成功的续播一直重试。
   */
  tolerance?: number;
  /**
   * 需要连续几轮读到目标附近才算成功。
   *
   * **这是防「乐观回报」的关键。** 不少电视收到 `Seek` 之后立刻就在
   * `GetPositionInfo` 里返回目标值，但那只是它记下了请求，解码器还没
   * 真的跳过去；紧接着它自己把进度重置成 0，从头开始放。
   *
   * 只确认一轮（原来的行为）会被这种设备骗过去：日志里 `tries=1`、
   * `actual` 和目标几乎相同，看着完全正常，用户听到的却是从头播放。
   *
   * 连续两轮都读到目标附近，说明进度真的稳在那里了，才算数。
   */
  confirmations?: number;
  /** 中途是否已放弃（用户退出投放 / 换了设备）。返回 true 就立刻停手。 */
  cancelled?: () => boolean;
}

export interface ResumeResult {
  /** 最终是否把进度对上了。 */
  ok: boolean;
  /** 试了几轮。 */
  tries: number;
  /** 最后一轮读到的进度，读不到是 null。 */
  position: number | null;
}

const DEFAULTS = {
  intervalMs: 300,
  attempts: 6,
  tolerance: 3,
  confirmations: 2,
};

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/**
 * 把设备定位到 `targetSeconds` 并确认它真的到位了。
 *
 * 目标小于 1 秒时直接返回成功：那是「从头放」，本来就不需要定位，
 * 而部分设备对 `Seek(0)` 反而会回 Fault。
 */
export async function resumeAt(
  targetSeconds: number,
  attempt: ResumeAttempt,
  options: ResumeOptions = {},
): Promise<ResumeResult> {
  const intervalMs = options.intervalMs ?? DEFAULTS.intervalMs;
  const maxAttempts = options.attempts ?? DEFAULTS.attempts;
  const tolerance = options.tolerance ?? DEFAULTS.tolerance;
  const needConfirm = Math.max(1, options.confirmations ?? DEFAULTS.confirmations);

  // 从头放不需要定位：既省一次往返，也避开部分设备对 Seek(0) 的 Fault。
  if (!(targetSeconds > 1)) {
    return { ok: true, tries: 0, position: 0 };
  }

  let position: number | null = null;
  let tries = 0;
  /** 连续读到目标附近的轮数。中间一旦掉出去就清零。 */
  let confirmed = 0;

  /*
   * **第一件事就是发 seek**，不做「先读再发」。
   *
   * 读一次进度是三次 SOAP 往返（DLNA）或一次命令往返（Cast），而这段
   * 时间设备已经在从头放出声了。先发能把这个「从头放」的窗口压到最短，
   * 用户最多听到几十毫秒的开头，而不是一两秒。
   *
   * 代价是「设备本来就已在目标位置」时会多一次无害的 seek——比听到
   * 开头再跳回来划算得多。
   */
  await attempt.seek(targetSeconds).catch(() => undefined);

  for (let i = 0; i < maxAttempts; i += 1) {
    // 发完先等设备生效再读，否则读到的一定是还没跳的旧进度，白费一轮。
    await wait(intervalMs);
    if (options.cancelled?.()) return { ok: false, tries, position };

    tries += 1;
    position = await attempt.position().catch(() => null);
    const near = position !== null && Math.abs(position - targetSeconds) <= tolerance;
    if (near) {
      /*
       * 读到目标附近了，但**不能立刻收手**。
       *
       * 有些电视收到 Seek 后立刻在 `GetPositionInfo` 里返回目标值，
       * 那只是它记下了请求；解码器还没跳过去，随后它把进度重置成 0
       * 从头播。只确认一轮就会被骗过去（日志里 `tries=1` 就是这种）。
       *
       * 要求连续 `needConfirm` 轮都读到目标附近，说明进度真的稳住了。
       */
      confirmed += 1;
      if (confirmed >= needConfirm) {
        return { ok: true, tries, position };
      }
    } else {
      // 掉出去了：之前的确认作废，重新数。
      confirmed = 0;
    }

    // 还没到位：补发一次定位。失败不中断，下一轮继续——设备常常前几次拒收。
    if (i < maxAttempts - 1) await attempt.seek(targetSeconds).catch(() => undefined);
  }

  return { ok: false, tries, position };
}
