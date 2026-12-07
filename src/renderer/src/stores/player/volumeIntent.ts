/**
 * 远端设备音量/静音的「意图保护」判定。
 *
 * 背景：设备侧 `SetVolume` 是**异步**生效的，而轮询每 1.5 秒读一次
 * `GetVolume`。两者一撞，用户拖到 30、轮询读到还没生效的 80，滑杆就弹回去。
 *
 * 保护窗口只防「本机刚下发、设备还没跟上」这一种情况，不能把用户在
 * 电视遥控器上调的音量也挡掉。所以除了截止时间，还要记下发值和下发前的
 * 旧值：保护期内如果读到一个「既不是 intent、也不是旧值」的设备侧音量，
 * 说明是遥控器改的，必须立即同步。
 */

/** 一次下发意图的完整现场。 */
export interface IntentState<T> {
  /** 保护期截止时刻（毫秒时间戳）；0 表示没有保护。 */
  until: number;
  /** 本次下发的目标值。 */
  value: T | null;
  /** 下发前的旧值。 */
  previous: T | null;
}

export function emptyIntent<T>(): IntentState<T> {
  return { until: 0, value: null, previous: null };
}

/** 读回值该怎么处理。 */
export type IntentVerdict =
  /** 设备已生效，保护可以结束，不用回写界面。 */
  | 'settled'
  /** 设备还是旧值（还没生效），跳过本轮回写。 */
  | 'pending'
  /** 既不是 intent 也不是旧值：遥控器改了，结束保护并同步。 */
  | 'external'
  /** 保护期已过（或数据不全），直接按设备值同步。 */
  | 'unprotected';

/**
 * 判定一次读回值。
 *
 * `deviceValue` 是设备此刻报的值，`playerValue` 是界面当前显示的值——
 * 后者只在 `'external'` 和 `'unprotected'` 两种结果下会被用到，
 * 由调用方决定怎么写回。
 */
export function judgeIntent<T>(
  intent: IntentState<T>,
  deviceValue: T,
  now: number,
): IntentVerdict {
  const protectedNow = intent.until > 0 && now < intent.until;
  if (!protectedNow || intent.value === null || intent.previous === null) {
    return 'unprotected';
  }
  if (deviceValue === intent.value) return 'settled';
  if (deviceValue === intent.previous) return 'pending';
  return 'external';
}

/** 下发一次意图：记下目标和旧值，开保护期。 */
export function armIntent<T>(target: T, previous: T, windowMs: number, now: number): IntentState<T> {
  return { until: now + windowMs, value: target, previous };
}

/** 结束保护（不论哪种原因）。 */
export function clearIntent<T>(): IntentState<T> {
  return emptyIntent<T>();
}
