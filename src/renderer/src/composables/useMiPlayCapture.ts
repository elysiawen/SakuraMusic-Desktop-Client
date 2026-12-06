/**
 * 小米妙播音频管线：取音频源 → 解成 PCM → 编成 AAC-LC AU → 推给主进程。
 *
 * 用 Electron 自带的 WebCodecs，**不需要 ffmpeg**（省掉 110 MB 的二进制）。
 *
 * 路径：
 *   fetch(src) → ArrayBuffer
 *     → AudioContext.decodeAudioData()      解成 48kHz 立体声 PCM
 *     → 每 1024 帧切一个 AudioData
 *     → AudioEncoder('mp4a.40.2')           编成裸 AAC AU
 *     → window.sakura.miplay.pushFrame()    交给主进程打包成 TS/RTP
 *
 * 为什么是「一次性解码」而不是实时采集：
 *   - 实时采集（captureStream）要求音频真的在播，只能拿到播放位置附近的 PCM，
 *     投送进度跟着本机播放器走，暂停就断流。
 *   - 一次性解码可以整首拿到，按自己的节奏推。代价是内存：
 *     一首 5 分钟的歌约 115 MB PCM（AudioBuffer 在 WebAudio 的堆外）。
 *
 * 关键坑（都踩过）：
 *   1. `AudioEncoder` 只在**安全上下文**存在。`data:` URL 里是 undefined，
 *      `sakura://`（注册为 standard+secure）和 `file://` 才有。
 *   2. 渲染进程开了 contextIsolation + sandbox，没有 Node 的 `Buffer`，
 *      必须传 `Uint8Array`。
 *   3. WebCodecs 的 timestamp 单位是**微秒**，不是纳秒。
 *   4. `AudioData` 要 f32-planar 且声道**连续拼接**，不是交错。
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type WC = any; // WebCodecs 运行时类型别名

export const SAMPLE_RATE = 48_000;
export const CHANNELS = 2;
export const SAMPLES_PER_AU = 1024;

/** 一个 AU 的时长（µs）。1024 samples @ 48 kHz = 21333 µs。 */
export const AU_DURATION_US = Math.floor((SAMPLES_PER_AU * 1_000_000) / SAMPLE_RATE);

/** 每次编码循环处理多少个 AU 后检查一次背压。 */
const PUSH_BATCH = 8;

/** 主进程队列低水位。降到这个值以下才继续编码。 */
const QUEUE_LOW = 16;

/** 每编码这么多 AU 让出一次主线程，避免长任务卡住界面。 */
const YIELD_EVERY = 2000;

export interface MiPlayCaptureOptions {
  /** 从第几秒开始（seek / 中途投送）。 */
  startS?: number;
  /** 进度回调，用于 UI 显示。 */
  onProgress?: (encoded: number, total: number) => void;
}

export interface MiPlayCapture {
  /**
   * 开始投送。
   *
   * `src` 是渲染进程能 fetch 到的任何地址：`sakura://app/media/...`、
   * http(s) 直链、`blob:`。blob 也能用（内容就在本进程内存里）。
   *
   * @param ids 目标设备 id。**多个设备共享同一条管线**——编码只做一次，
   *            AU 广播给所有目标。不是每台设备一条管线（那会编码 N 次）。
   */
  start(ids: string[], src: string, opts?: MiPlayCaptureOptions): Promise<void>;
  stop(): Promise<void>;
  suspend(): void;
  resume(): void;
  /** 是否还在推。 */
  isRunning(): boolean;
  /** 当前推给了哪些设备。 */
  targets(): string[];
  /**
   * 投放中更换目标（加一台 / 掉一台），**不重启管线**。
   *
   * 只换目标列表，编码游标和 PCM 都不动——重新 `start()` 会把
   * `cursor` 归零、重编整首，还在放的那台会听到从头开始。
   *
   * @returns 管线当前是否在跑。`false` 表示调用方需要自己 `start()`：
   *          目标有了但管线是停的（比如上一次全退后缓存还在），
   *          只 `setTargets` 不会让它复活。
   */
  setTargets(ids: string[]): boolean;
}

export function useMiPlayCapture(): MiPlayCapture {
  let encoder: WC = null;
  let audioCtx: AudioContext | null = null;
  /**
   * 推流目标。
   *
   * **多设备共享一条管线**：编码只做一次，每个 AU 广播给所有目标。
   * 之前的 `let activeId: string | null` 是单设备时代的写法。
   *
   * 用数组而不是 Set：顺序稳定，日志好读，而且只有个位数设备，
   * `includes` 的开销可以忽略。
   */
  let targetIds: string[] = [];
  let running = false;
  let suspended = false;

  /** 已解码的 PCM（每个声道一个 Float32Array）。 */
  let pcm: Float32Array[] = [];
  /** 已编码到第几个 AU。 */
  let cursor = 0;
  let totalAu = 0;
  /** 主循环令牌，stop() 时自增以取消在跑的循环。 */
  let loopToken = 0;

  /**
   * PCM 缓存。
   *
   * seek 时**必须复用**已经解码好的 PCM，否则每次拖进度条都要
   * 重新下载整首歌 + 重新解码（36 MB FLAC 约 1 秒），
   * 用户体感就是「跳转要等好几秒」。
   *
   * 缓存按 `src` 认：换了歌就失效。
   */
  let cachedSrc: string | null = null;
  let cachedPcm: Float32Array[] = [];
  let cachedTotalAu = 0;

  /** 取 AudioEncoder 构造器；不存在就抛错，不要静默失败。 */
  function getAudioEncoder(): WC {
    const Ctor = (window as unknown as { AudioEncoder?: WC }).AudioEncoder;
    if (!Ctor) {
      throw new Error(
        'WebCodecs AudioEncoder 不可用。' +
        '它只在安全上下文存在——页面必须从 sakura:// 或 file:// 加载。',
      );
    }
    return Ctor;
  }

  /**
   * 建编码器。
   *
   * bitrate 用 192k，和 Python 参考实现（ffmpeg `-b:a 192k`）一致。
   * 之前写 320k，帧会比参考实现大不少。
   */
  function createEncoder(onAu: (au: Uint8Array, ptsUs: number) => void): WC {
    const AudioEncoderCtor = getAudioEncoder();
    const enc = new AudioEncoderCtor({
      output: (chunk: WC) => {
        const au = new Uint8Array(chunk.byteLength);
        chunk.copyTo(au);
        // WebCodecs timestamp 单位是微秒
        onAu(au, Math.floor(chunk.timestamp));
      },
      error: (e: unknown) => { console.error('[MiPlay] AudioEncoder error:', e); },
    });
    enc.configure({
      codec: 'mp4a.40.2', // AAC-LC
      sampleRate: SAMPLE_RATE,
      numberOfChannels: CHANNELS,
      bitrate: 192_000,
    });
    return enc;
  }

  /**
   * 等主进程队列降下来（背压）。
   *
   * 渲染进程编码一首歌只要两三秒，主进程按 46 AU/秒往外送。
   * 不等的话几秒内就能把队列灌满，队列一丢帧就等于丢歌。
   *
   * **多设备时取所有设备队列的深度**，不能只看一台：
   * 每台设备的推流速度独立（网络、缓冲、解码能力都不同），
   * 只看主设备的话，慢的那台队列会一路涨到丢帧。
   * 最慢的那台决定整体节奏——这也是多设备时管线变慢的唯一原因。
   */
  async function waitForDrain(token: number): Promise<void> {
    for (;;) {
      if (token !== loopToken || !running || targetIds.length === 0) return;

      let maxDepth = 0;
      try {
        const depths = await Promise.all(
          targetIds.map(async (id) => {
            try {
              return await window.sakura.miplay.queueDepth(id);
            } catch {
              return 0; // 这台会话可能已经没了，不拖累其余
            }
          }),
        );
        maxDepth = depths.length > 0 ? Math.max(...depths) : 0;
      } catch {
        return;
      }
      if (maxDepth <= QUEUE_LOW) return;
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  /** 编码 [startAu, endAu) 这一段，中间按批做背压。 */
  async function encodeRange(token: number, startAu: number, endAu: number): Promise<void> {
    if (!encoder) return;
    /*
     * `pcm` 可能已经被并发的 start() 清空（它开头会 `pcm = []`）。
     * 空数组时 `pcm[pcm.length - 1]` 是 `pcm[-1]` → `undefined`，
     * 下面读 `src.length` 会抛 TypeError，整条管线挂掉。
     */
    if (pcm.length === 0) return;

    const AudioDataCtor = (window as unknown as { AudioData: WC }).AudioData;

    for (let k = startAu; k < endAu; k++) {
      if (token !== loopToken || !running) return;

      const base = k * SAMPLES_PER_AU;
      const planar = new Float32Array(SAMPLES_PER_AU * CHANNELS);
      for (let c = 0; c < CHANNELS; c++) {
        const src = pcm[Math.min(c, pcm.length - 1)];
        if (!src) continue;
        const n = Math.max(0, Math.min(SAMPLES_PER_AU, src.length - base));
        if (n > 0) planar.set(src.subarray(base, base + n), c * SAMPLES_PER_AU);
      }

      const data = new AudioDataCtor({
        format: 'f32-planar',
        sampleRate: SAMPLE_RATE,
        numberOfFrames: SAMPLES_PER_AU,
        numberOfChannels: CHANNELS,
        timestamp: k * AU_DURATION_US,
        data: planar,
      });

      try {
        encoder.encode(data);
      } catch (e) {
        console.warn('[MiPlay] encode failed:', e);
      }
      data.close();
      cursor = k + 1;

      if (k % YIELD_EVERY === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  }

  async function start(ids: string[], src: string, opts: MiPlayCaptureOptions = {}): Promise<void> {
    /*
     * 不要在这里 `await stop()`。
     *
     * stop() 会 `loopToken++`，而下面马上又要 `++loopToken` 拿新 token。
     * 两个 start() 并发时（投送 watcher 一个、seek 重启一个），
     * 后到的 stop() 会把先到的 start() 的 token 废掉，
     * 于是先到的循环第一步 `token !== loopToken` 就返回——
     * 表现就是「握手、元数据、进度都正常，但一个 AU 都没推上去」。
     *
     * 改成同步清理：只关资源，不动 token。
     */
    closeResources();
    const token = ++loopToken;
    targetIds = [...ids];
    running = targetIds.length > 0;
    suspended = false;
    cursor = 0;
    if (targetIds.length === 0) return;
    /*
     * 不要 `pcm = []`。
     *
     * 旧循环（如果还在跑）持有的是同一个模块级变量。这里清空会让它
     * 在 `encodeRange` 里读到 `pcm[-1]` → undefined → TypeError。
     *
     * 新循环马上会在下面重新赋值 `pcm`；旧循环靠 `token !== loopToken`
     * 在下一个检查点自己退出，不需要在这里破坏它的数据。
     */
    totalAu = 0;

    try {
      /*
       * 1. 拿 PCM。
       *
       * 同一首歌 seek 时直接复用缓存——这是跳转快慢的关键。
       * 之前每次 seek 都重新 fetch + decodeAudioData，
       * 36 MB FLAC 光解码就要 1 秒，加上网络和 800 ms 起播延迟，
       * 用户体感就是「跳一下要等好几秒」。
       */
      if (cachedSrc === src && cachedPcm.length > 0) {
        console.log('[MiPlay] 复用已解码 PCM（seek）');
        pcm = cachedPcm;
        totalAu = cachedTotalAu;
      } else {
        console.log(`[MiPlay] 读取音频源: ${src.slice(0, 120)}`);
        const res = await fetch(src);
        if (!res.ok) throw new Error(`音频源读取失败: HTTP ${res.status}`);
        const ab = await res.arrayBuffer();
        console.log(`[MiPlay] 音频 ${(ab.byteLength / 1048576).toFixed(1)} MB`);

        // AudioContext 指定 48kHz，decodeAudioData 会顺手重采样
        audioCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
        const t0 = performance.now();
        const audio = await audioCtx.decodeAudioData(ab);
        console.log(
          `[MiPlay] 解码完成 ${Math.round(performance.now() - t0)} ms: ` +
          `${audio.numberOfChannels}ch @ ${audio.sampleRate}Hz, ${audio.length} 帧`,
        );

        if (token !== loopToken) return;

        const decoded: Float32Array[] = [];
        for (let c = 0; c < CHANNELS; c++) {
          decoded.push(audio.getChannelData(Math.min(c, audio.numberOfChannels - 1)));
        }

        // 存进缓存（下次 seek 直接用）
        cachedSrc = src;
        cachedPcm = decoded;
        cachedTotalAu = Math.ceil(audio.length / SAMPLES_PER_AU);

        pcm = decoded;
        totalAu = cachedTotalAu;
      }

      // 2. 起编码。seek 时从对应 AU 开始。
      const startAu = Math.max(0, Math.floor(((opts.startS ?? 0) * SAMPLE_RATE) / SAMPLES_PER_AU));
      cursor = startAu;

      encoder = createEncoder((au, ptsUs) => {
        if (targetIds.length === 0 || !running) return;
        /*
         * 广播给所有目标。
         *
         * **编码只做一次，AU 复用**——这是方案 B 的核心：
         * 3 台设备不是编码 3 次，而是一次编码 3 次 pushFrame。
         * AAC 帧是独立可解码单元，同一个 AU 给不同设备完全合法。
         *
         * PTS 也共享同一个值：各设备的 `TIME_OFFSET` 已在 `seekToStart`
         * 里按同一个 `targetMs` 对齐，所以同一个 `ptsUs` 在每台设备上
         * 都对应同一个播放位置。
         */
        for (const id of targetIds) {
          try {
            window.sakura.miplay.pushFrame(id, au, ptsUs);
          } catch (e) {
            console.warn(`[MiPlay] pushFrame 失败 (${id}):`, e);
          }
        }
      });

      console.log(`[MiPlay] 开始编码 AU ${startAu}..${totalAu}`);

      // 4. 分批编码，每批之间做背压
      for (let k = startAu; k < totalAu; k += PUSH_BATCH) {
        if (token !== loopToken || !running) return;

        // 暂停：原地等，不推进
        while (suspended && token === loopToken && running) {
          await new Promise((r) => setTimeout(r, 50));
        }
        if (token !== loopToken || !running) return;

        await encodeRange(token, k, Math.min(k + PUSH_BATCH, totalAu));
        await waitForDrain(token);
        opts.onProgress?.(cursor, totalAu);
      }

      // 5. 收尾
      if (encoder) {
        try { await encoder.flush(); } catch { /* 已关 */ }
      }
      console.log(`[MiPlay] 编码结束，共 ${cursor} AU`);

      /*
       * 告诉主进程「没有更多 AU 了」。
       *
       * 主进程据此判断这首是否播完（AU 送完 ≠ 播完，还要等缓冲放完），
       * 播完之后才会让渲染侧切下一首。不通知的话它会一直以为还在编码，
       * 自动切歌永远不触发。
       *
       * **每台设备都要通知**：主进程是按会话判断的，漏掉一台那台就
       * 永远停在「还在编码」，整组（fanout）的 `stopped` 也就永远为假。
       */
      for (const id of targetIds) {
        try {
          window.sakura.miplay.sourceEnded(id);
        } catch (e) {
          console.warn(`[MiPlay] sourceEnded 失败 (${id}):`, e);
        }
      }
    } catch (e) {
      console.error('[MiPlay] 音频管线失败:', e);
      throw e;
    } finally {
      if (token === loopToken) {
        running = false;
        // 注意：**不清 pcm**。它和 cachedPcm 是同一个数组，
        // 清了缓存就失效，下次 seek 又要重新解码。
      }
    }
  }

  /** 同步关掉编码器和 AudioContext，不动 token。start() 内部复用。 */
  function closeResources(): void {
    if (encoder) {
      try { encoder.close(); } catch { /* 已关 */ }
      encoder = null;
    }
    if (audioCtx) {
      const ctx = audioCtx;
      audioCtx = null;
      // close() 是异步的，但不需要等——旧 context 自己会回收
      void ctx.close().catch(() => { /* 已关 */ });
    }
  }

  async function stop(): Promise<void> {
    running = false;
    suspended = false;
    loopToken++;
    targetIds = [];
    cursor = 0;
    pcm = [];
    // 停投放才清缓存；seek 走的是 start()，不经过这里
    cachedSrc = null;
    cachedPcm = [];
    cachedTotalAu = 0;
    closeResources();
  }

  function suspend(): void {
    suspended = true;
  }

  function resume(): void {
    suspended = false;
  }

  function isRunning(): boolean {
    return running;
  }

  function targets(): string[] {
    return [...targetIds];
  }

  /**
   * 投放中更换目标（加一台 / 掉一台），**不重启管线**。
   *
   * 只换目标列表，编码游标和 PCM 都不动——重新 `start()` 会把
   * `cursor` 归零、重编整首，还在放的那台会听到从头开始。
   *
   * @returns 管线当前是否在跑。`false` 表示调用方需要自己 `start()`：
   *          目标有了但管线是停的（比如上一次全退后缓存还在），
   *          只 `setTargets` 不会让它复活。
   */
  function setTargets(ids: string[]): boolean {
    targetIds = [...ids];
    /*
     * 全没了就把 `running` 置假，让编码循环自然退出。
     *
     * 不要在这里 `stop()`：那会清 PCM 缓存，下次再投要重新解码整首。
     */
    if (targetIds.length === 0) running = false;
    return running;
  }

  return { start, stop, suspend, resume, isRunning, targets, setTargets };
}
