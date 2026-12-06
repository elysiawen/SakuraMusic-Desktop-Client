/**
 * 「这一首到底放完了没有」的判定。
 *
 * 为什么不能只读设备**此刻**上报的状态：
 *
 * - 实测那台 Redmi 电视放完一首后会把 `RelTime` 和 `TrackDuration` 一起归零；
 * - 有的设备干脆把 `NrTracks` 清零、报 `NO_MEDIA_PRESENT`；
 * - Cast 接收器在 `IDLE` 时也可能把 `currentTime` 归 0。
 *
 * 这些情况下「进度 == 时长」这个等式永远不成立，于是自动切歌永远不触发——
 * 界面就停在那一首上，进度条不动，用户按播放也拉不回来（设备已经不在播放态，
 * 必须重新 SetAVTransportURI / LOAD 才有内容可放）。
 *
 * 所以判定要基于**轮询累积出来的证据**，而不是某一帧的快照：
 * 见过的最远进度、设备报过的最长时长、以及这首到底有没有真的响过。
 *
 * 两个协议共用这一份：DLNA 和 Cast 的上报差异只是「字段名不同」，
 * 「播完怎么判」是同一个问题。
 */

/** 一首曲目的播放证据。 */
export interface PlaybackEvidence {
  /** 见过的最远进度（秒）。 */
  peak: number;
  /** 设备报过的最长时长（秒），只增不减。 */
  duration: number;
  /** 本地曲目自带的时长（秒）：设备从头到尾都报 0 时兜底。 */
  expected: number;
  /** 这首是否真的开始播过（进度到过 1 秒，或设备报过 PLAYING）。 */
  started: boolean;
  /** 见过暂停态且之后没再播。仅作记录，判定本身不靠它（见 `ended`）。 */
  paused: boolean;
  /**
   * 连续几轮「进度没有往前走」。
   *
   * 这是区分**缓冲**和**其实已经放完**的唯一可靠信号：设备在尾部卡住时，
   * 状态词是骗人的——有的停在 `TRANSITIONING`，有的停在 `PLAYING`，
   * 进度却再也不动了。见 `ended` 里对这两态的容忍。
   */
  stalled: number;
  /** 上一轮看到的进度，用来数 `stalled`。 */
  last: number;
  /** 收到过多少轮样本。用来限定「陈旧样本」过滤只作用于刚投送的那几轮。 */
  samples: number;
  /**
   * 这首**真的在放**的累计秒数（墙钟，暂停期间不计）。
   *
   * 用途只有一个：兜住「设备全程把 `RelTime` 报成 `00:00:00`」这一类渲染器。
   * 它们的进度永远到不了尾部，光靠进度判定永远判不出播完。
   */
  active: number;
  /** 上一轮采样时的墙钟（毫秒），用来累加 `active`。0 表示还没采过。 */
  lastAt: number;
  /** 上一轮的状态词，决定这段间隔算不算「在放」。 */
  lastState: string;
}

/** 一次轮询拿到的、与判定有关的最小信息。 */
export interface PlaybackSample {
  /** 归一化后的传输状态：`PLAYING` / `PAUSED_PLAYBACK` / `STOPPED` / `TRANSITIONING` … */
  state: string;
  /** 设备此刻报的进度（秒）。 */
  positionSeconds: number;
  /** 设备此刻报的时长（秒）；播完后常被归零。 */
  durationSeconds: number;
  /** 传输层是否报了硬错误（解码失败、URI 不可达）。 */
  errored?: boolean;
}

const EMPTY: PlaybackEvidence = {
  peak: 0,
  duration: 0,
  expected: 0,
  started: false,
  paused: false,
  stalled: 0,
  last: 0,
  samples: 0,
  active: 0,
  lastAt: 0,
  lastState: '',
};

/**
 * 进度停在尾部多久才算「放完」，单位是轮询次数（1.5 秒一次）。
 *
 * 取 2 是因为设备在曲末本来就会有一两轮状态抖动：`TRANSITIONING` 收尾、
 * 缓冲下一段、或者干脆报 `STOPPED` 之后又被自己的播放器拉回来。
 * 只给 1 轮的话，正常播放中偶发的一次 `TRANSITIONING` 就会把歌跳掉。
 */
const STALLED_SAMPLES = 2;

/**
 * `PLAYING` 停在尾部多久才认输。
 *
 * `PLAYING` 本来是最强的「还在放」信号，所以给得比 `TRANSITIONING` 宽松得多
 * （8 轮 ≈ 12 秒）。但**不能无限等**：有些渲染器放完之后状态词永远是
 * `PLAYING`，进度却冻在最后一帧，不认输就等于这一首永远不结束。
 */
const FROZEN_SAMPLES = 8;

/**
 * 暂停态下判「放完」的容差（秒）。
 *
 * 比正常容差紧得多：用户按暂停多半发生在歌中间，那时候离尾部还很远，
 * 天然不会命中；而在最后两三秒按暂停、和「设备放完自己停在暂停态」
 * 这两件事只差这么一点，用 2 秒把它们分开。
 */
const PAUSE_TAIL_SECONDS = 2;

/** 一份证据表，按设备 id 存。 */
export class EvidenceBook {
  private readonly entries = new Map<string, PlaybackEvidence>();

  /**
   * 开始播一首新歌时调用。
   *
   * `expectedSeconds` 是本地曲目自带的时长：设备可能全程都报 0（尤其是
   * 刚投送的头几秒），没有这个兜底就永远算不出「尾部」。
   */
  reset(id: string, expectedSeconds = 0): void {
    this.entries.set(id, {
      ...EMPTY,
      expected: Number.isFinite(expectedSeconds) && expectedSeconds > 0 ? expectedSeconds : 0,
    });
  }

  /** 每轮轮询都调一次，累积证据。 */
  note(id: string, sample: PlaybackSample): PlaybackEvidence {
    const entry = this.entries.get(id) ?? { ...EMPTY };
    const total = entry.duration > 0 ? entry.duration : entry.expected;

    /*
     * 刚投送完的头一两轮，设备可能还在报**上一首**的进度（`SetAVTransportURI`
     * 之后它还没来得及把 RelTime 归零）。这种样本必须整条丢掉：
     *
     * - 记进 `peak` 会让「到过尾部」这一条凭空成立，新歌一开播就被判成放完；
     * - 记进 `stalled` 又会让「停滞」凭空成立。
     *
     * 判据是「进度超过这一首的时长」——一首歌不可能比它自己还长。
     *
     * **只在前几轮生效**：曲目自报的时长偶尔偏小（试听片段、或上游给的
     * 元数据不准），一直开着这个过滤，后面每一轮正常进度都会被当成陈旧丢掉，
     * 反而把播完判定饿死。
     */
    entry.samples += 1;
    const stale = entry.samples <= 2 && total > 0 && sample.positionSeconds > total + 2;
    if (!stale) {
      entry.peak = Math.max(entry.peak, sample.positionSeconds);
      entry.duration = Math.max(entry.duration, sample.durationSeconds);
      /*
       * `started` 有两条来源：
       * - 进度真的到过 1 秒；
       * - 设备报过 `PLAYING`（有的渲染器 RelTime 一直是 0，但声音确实在放）。
       *
       * 两条缺一不可：只认进度会漏掉不报进度的设备，只认状态会把
       * 「投过去没起来、却挂着 PLAYING」的设备当成放过（那会一路跳完整个队列）。
       */
      if (entry.peak >= 1 || sample.state === 'PLAYING') entry.started = true;
      entry.stalled = sample.positionSeconds > entry.last ? 0 : entry.stalled + 1;
      entry.last = sample.positionSeconds;
    }

    if (sample.state === 'PLAYING') entry.paused = false;
    else if (sample.state === 'PAUSED_PLAYBACK') entry.paused = true;

    /*
     * 累加「真的在放」的墙钟时间。
     *
     * 上一轮的**状态**决定这段间隔算不算在放（`PLAYING` 才算；暂停和
     * 缓冲都不算）。用状态词而不是进度差，是因为这里正是要兜住
     * 「进度根本不报」的设备。
     *
     * 单次间隔封顶 5 秒：窗口切到后台、机器休眠回来时，两次采样可能隔了
     * 十几分钟，不封顶会把整首歌一次算进去，于是「播完」立刻成立。
     */
    const now = Date.now();
    if (entry.lastAt > 0 && entry.lastState === 'PLAYING') {
      const delta = (now - entry.lastAt) / 1000;
      if (delta > 0) entry.active += Math.min(delta, 5);
    }
    entry.lastAt = now;
    entry.lastState = sample.state;

    this.entries.set(id, entry);
    return entry;
  }

  get(id: string): PlaybackEvidence | undefined {
    return this.entries.get(id);
  }

  /** 展示用的时长：优先设备报过的最长值，其次本地曲目时长。 */
  durationOf(id: string, fallback = 0): number {
    const entry = this.entries.get(id);
    return entry?.duration || entry?.expected || fallback;
  }

  /**
   * 这一轮是否等于「这首自然放完了」。
   *
   * 判定顺序有讲究，每一步都在挡一种误判：
   *
   * 1. 传输错误 —— 不是播完，先摘掉；
   * 2. 从没真的响过 —— 那是「投过去没起来」（多半容器不支持），
   *    当成播完会一路跳完整张队列，比卡住更糟；
   * 3. **没到过尾部** —— 直接排除。尾部有两条独立证据：进度到过尾部，
   *    或者墙钟证明整首真的放完了（兜住不报进度的设备）。这一条也是
   *    「用户暂停在歌中间」不会被误判成播完的原因（那时离尾部还很远）；
   * 4. 剩下按状态词细分：暂停看更紧的尾部容差、`PLAYING` / `TRANSITIONING`
   *    看停滞轮数。
   *
   * 为什么不再用「见过暂停就一律不算播完」：那个标记是**整首粘住**的。
   * 设备在曲末报一次 `PAUSED_PLAYBACK`（不少渲染器放完就停在这个状态上，
   * 而不是 `STOPPED`），标记一亮，这一首就永远判不出结束——表现正是
   * 「有时候播完不会自动切下一首」。尾部判据已经能挡住「暂停在歌中间」，
   * 不需要再用一个永久标记。
   */
  ended(id: string, sample: PlaybackSample): boolean {
    if (sample.errored) return false;

    const entry = this.entries.get(id);
    if (!entry || !entry.started) return false;

    const total = entry.duration > 0 ? entry.duration : entry.expected;
    if (total <= 0) return false;

    // 容差随曲长缩放：设备上报的进度不一定精确到最后一帧，
    // 而长曲按固定 3 秒判会漏（进度上报的抖动本身就有几秒）。
    const tolerance = Math.max(3, Math.min(8, total * 0.03));
    const atTail =
      entry.peak >= total - tolerance || sample.positionSeconds >= total - tolerance;

    /*
     * 进度完全不可信的那一类设备（`RelTime` 恒为 `00:00:00`）：
     * 用「真的在放了多少秒」兜底。
     *
     * 两个条件都要：
     * - `active` 已经接近整首时长 —— 它确实完整放了一遍；
     * - 进度**停住了** —— 排除「正在推进的缓冲」这种正常中间态。
     *
     * `active` 只在状态为 `PLAYING` 的间隔里累加，所以它天然不会超过
     * 真实播放时长；`RelTime` 恒 0 的设备进度不动，`stalled` 会一直涨，
     * 这条路径正好接住它们。
     */
    const byClock =
      !atTail && entry.active >= total - tolerance && entry.stalled >= STALLED_SAMPLES;
    if (!atTail && !byClock) return false;

    /*
     * 暂停态：设备停在尾部（用户按了暂停，或设备放完自己停在暂停态）。
     * 用更紧的容差，把「最后两三秒按了暂停」排除在外。
     * `byClock` 走这里时不收紧——墙钟已经证明它整首放完了。
     */
    if (sample.state === 'PAUSED_PLAYBACK') {
      if (byClock) return true;
      return entry.peak >= total - PAUSE_TAIL_SECONDS;
    }

    /*
     * `PLAYING` 但进度冻住了：部分渲染器放完永远报 `PLAYING`。
     * 给足轮数才认输，别把「网络卡了一下」当成放完。
     */
    if (sample.state === 'PLAYING') {
      return entry.stalled >= FROZEN_SAMPLES || byClock;
    }

    /*
     * `TRANSITIONING` 在曲末极其常见：设备放完这一首、准备收尾时就是这个状态。
     * 以前这里直接 return false，于是这些设备**永远**等不到自动切歌。
     * 现在只要进度在尾部停住两轮以上，就按放完处理；还在推进的缓冲不受影响
     * （`stalled` 会被清零）。
     */
    if (sample.state === 'TRANSITIONING') return entry.stalled >= STALLED_SAMPLES;

    // `STOPPED` / `NO_MEDIA_PRESENT` / 其它：进度到过尾部就算放完。
    return true;
  }

  forget(id: string): void {
    this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
  }
}
