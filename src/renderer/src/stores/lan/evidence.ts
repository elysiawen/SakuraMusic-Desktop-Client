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
  /** 这首是否真的开始播过（进度到过 1 秒）。 */
  started: boolean;
  /** 见过暂停态且之后没再播：暂停期间设备自己休眠不算播完。 */
  paused: boolean;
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
};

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
    entry.peak = Math.max(entry.peak, sample.positionSeconds);
    entry.duration = Math.max(entry.duration, sample.durationSeconds);
    if (entry.peak >= 1) entry.started = true;
    if (sample.state === 'PLAYING') entry.paused = false;
    else if (sample.state === 'PAUSED_PLAYBACK') entry.paused = true;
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
   * 1. 在放 / 暂停 / 缓冲 / 传输错误 —— 都不是播完，先摘掉；
   * 2. 从没真的响过 —— 那是「投过去没起来」（多半容器不支持），
   *    当成播完会一路跳完整张队列，比卡住更糟；
   * 3. 暂停后设备自己休眠 —— 用户还要接着听，别给他换歌；
   * 4. 剩下的才是「停了，且进度确实走到过尾部」。
   */
  ended(id: string, sample: PlaybackSample): boolean {
    if (
      sample.state === 'PLAYING' ||
      sample.state === 'PAUSED_PLAYBACK' ||
      sample.state === 'TRANSITIONING'
    ) {
      return false;
    }
    if (sample.errored) return false;

    const entry = this.entries.get(id);
    if (!entry || !entry.started) return false;
    if (entry.paused) return false;

    const total = entry.duration > 0 ? entry.duration : entry.expected;
    if (total <= 0) return false;

    // 容差随曲长缩放：设备上报的进度不一定精确到最后一帧，
    // 而长曲按固定 3 秒判会漏（进度上报的抖动本身就有几秒）。
    const tolerance = Math.max(3, Math.min(8, total * 0.03));
    return entry.peak >= total - tolerance || sample.positionSeconds >= total - tolerance;
  }

  forget(id: string): void {
    this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
  }
}
