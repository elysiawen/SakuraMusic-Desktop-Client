import { computed, getCurrentScope, onScopeDispose, ref, watch, type ComputedRef } from 'vue';

/**
 * 滑杆的两个通用原语：**按住草稿**和**节流下发**。
 *
 * 为什么需要它们：滑杆的显示值来自轮询（设备真实位置 / 真实音量），
 * 而用户拖动的值和设备生效的值之间隔着一个网络往返。这段时间里如果
 * 直接把草稿丢掉，滑杆会先弹回旧值、等设备处理完再弹到新值——用户
 * 看到的就是「来回跳」。纯防抖解决不了这个：问题不是频率，是**时序**。
 *
 * 所以拆成两件事：
 * - `createSliderDraft`：松手后继续按住草稿，直到设备报回的值追上它；
 * - `throttleTrailing`：拖动期间限制下发频率，避免把设备打爆。
 */

/** 松手后最多再把草稿按住多久。超过就认设备的真实值。 */
const DEFAULT_HOLD_MS = 1200;

/** 真实值进到这个范围内，就算设备已经跟上了。 */
const DEFAULT_TOLERANCE = 2;

export interface SliderDraftOptions {
  /**
   * 松手后最多按住草稿多久。
   *
   * 设太小等于没修（设备还没跟上就放开了）；设太大则设备明明没反应，
   * 滑块却一直显示用户拖到的位置，看起来像「拖了但没用」。
   * 一般取 1~1.5 个轮询周期。
   */
  holdMs?: number;

  /**
   * 判定「设备已经跟上」的容差。
   *
   * 进度条按秒算，2 秒内都算跟上；音量是 0–100 的整数，1 就够。
   */
  tolerance?: number;
}

export interface SliderDraft {
  /** 该显示的值：拖动中或等待设备确认期间是草稿，其余是真实值。 */
  readonly shown: ComputedRef<number>;

  /** 当前草稿值，没有草稿时为 null。 */
  readonly draft: ComputedRef<number | null>;

  /** 是否还按着草稿（拖动中或等设备跟上）。 */
  readonly holding: ComputedRef<boolean>;

  /** 拖动中调用。只记草稿，不下发任何指令。 */
  drag: (value: number) => void;

  /** 松手时调用。继续按住草稿，直到设备追上或超时。 */
  release: (value: number) => void;

  /** 立刻放弃草稿，回到真实值。 */
  cancel: () => void;
}

/**
 * 建一个「按住草稿直到设备追上」的滑杆状态。
 *
 * `live` 是个 getter，每次真实值变化时（轮询更新）都会被 `watch` 看到；
 * 一旦它落进容差范围就立刻放开草稿——不用等满 `holdMs`，手感才跟得上。
 */
export function createSliderDraft(
  live: () => number,
  options: SliderDraftOptions = {},
): SliderDraft {
  const holdMs = options.holdMs ?? DEFAULT_HOLD_MS;
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;

  const draft = ref<number | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;

  function clearTimer(): void {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  }

  function cancel(): void {
    clearTimer();
    draft.value = null;
  }

  function drag(value: number): void {
    // 拖动中不再需要超时兜底：用户手还按着，草稿就该一直有效。
    clearTimer();
    draft.value = Number.isFinite(value) ? value : null;
  }

  function release(value: number): void {
    if (!Number.isFinite(value)) {
      cancel();
      return;
    }
    draft.value = value;
    clearTimer();
    /*
     * 兜底：设备可能压根没反应（不支持定位、掉线、或它报的位置和我们要的
     * 差得远）。超时后交还给真实值，滑块不会永远停在用户拖到的地方。
     */
    timer = setTimeout(() => {
      draft.value = null;
      timer = undefined;
    }, holdMs);
  }

  /*
   * 真实值追上来了就放开草稿。
   *
   * 这是「不来回跳」的关键一步：松手后设备还在报旧位置，如果立刻清掉草稿，
   * 滑块会先弹回旧位置、等设备处理完再弹到新位置。
   */
  watch(live, (current) => {
    if (draft.value === null) return;
    if (Math.abs(current - draft.value) > tolerance) return;
    cancel();
  });

  if (getCurrentScope()) onScopeDispose(cancel);

  return {
    shown: computed(() => draft.value ?? live()),
    draft: computed(() => draft.value),
    holding: computed(() => draft.value !== null),
    drag,
    release,
    cancel,
  };
}

export interface Throttled<A extends unknown[]> {
  /** 记录一次调用；距上次真正执行不足 `intervalMs` 时推迟到最后。 */
  call: (...args: A) => void;

  /** 立刻执行挂起的调用（松手、切换设备时用）。 */
  flush: () => void;

  /** 丢掉挂起的调用。 */
  cancel: () => void;
}

/**
 * 尾部节流：保证**最后一次**调用一定会被执行。
 *
 * 为什么不用普通防抖：音量这种要边拖边生效的东西，防抖意味着拖动过程中
 * 完全没反应、只有停手才生效，手感很差。节流是「边拖边生效，但别太密」；
 * 尾部保证用户松手时的最终值一定落地。
 */
export function throttleTrailing<A extends unknown[]>(
  fn: (...args: A) => void,
  intervalMs: number,
): Throttled<A> {
  let lastAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: A | null = null;

  function fire(): void {
    timer = undefined;
    if (pending === null) return;
    const args = pending;
    pending = null;
    lastAt = Date.now();
    fn(...args);
  }

  function call(...args: A): void {
    pending = args;
    const wait = intervalMs - (Date.now() - lastAt);
    if (wait <= 0) {
      // 距上次够久了：立刻执行，别让第一次拖动也等一个间隔。
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      fire();
      return;
    }
    if (timer === undefined) timer = setTimeout(fire, wait);
  }

  function flush(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    fire();
  }

  function cancel(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    pending = null;
  }

  return { call, flush, cancel };
}
