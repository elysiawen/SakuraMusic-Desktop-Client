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

/**
 * 每编码这么多 AU 让出一次主线程，避免长任务卡住界面。
 *
 * ## 为什么从 2000 降到 128
 *
 * `PUSH_BATCH = 8` 里那句 `await waitForDrain()` 在队列浅时**同步返回**
 * （队列没超水位就直接 return，只是个微任务，不让出渲染）。所以真实行为
 * 是：连续 2000 帧（42.7 秒音频）在一个宏任务链里跑完，才 `setTimeout(0)`
 * 让一次。
 *
 * 一首 5 分钟的歌 = 7 个 40~100ms 的**不可中断**块，全部集中在编码那
 * 2~3 秒内。用户感知是「点了投放，窗口僵住，动画停、点击无响应」，
 * 然后突然恢复——第一反应是卡死了，第二反应是再点一次。
 *
 * 128 帧 ≈ 2.7 秒音频，单块耗时降到 5~13ms，远低于 50ms 的长任务阈值。
 * 代价是多几次 `setTimeout(0)`（每 2.7 秒一次，可忽略）。
 */
const YIELD_EVERY = 128;

/**
 * PCM 缓存空闲多久后释放（毫秒）。
 *
 * 一首 5 分钟的歌解码后约 115 MB（2ch × 48kHz × 300s × 4B）。
 * `stop()` 会释放，但 `setTargets([])`（投放中设备全掉线）原来不会——
 * 那台设备的 PCM 就一直挂着。
 *
 * 投送结束（含掉线）后等这么久再放：覆盖「用户马上重新投送同一首」
 * 的场景，避免刚释放又得重新下载解码。
 */
const PCM_IDLE_RELEASE_MS = 60_000;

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
  /**
   * 预热：提前把音频解成 PCM 存进缓存，投送时直接命中。
   *
   * ## 为什么需要
   *
   * 投送路径要「整首下载 + 整首解码」才出第一帧。中转模式下 36 MB FLAC
   * 是几十秒、90 MB 高码率无损是两分多钟。这期间设备那边**已经握手完成、
   * 屏幕亮起播放卡片、显示歌名封面**，但一点声音都没有——用户第一反应
   * 是「投送坏了」。
   *
   * 预热把这一步挪到用户还在本机听歌的时候做，投送时直接命中缓存，
   * 首帧延迟从几十秒降到接近 0。
   *
   * ## 调用时机很关键
   *
   * **必须等 BFF 音频缓存转正之后**（`player.audioCache === 'full'`）。
   * 起播瞬间就预热的话，本机 `<audio>` 还在流式拉、磁盘上只有半截文件，
   * 预热这一遍等于**第二次全量下载**——服务器上行翻倍，本机播放还跟着卡。
   *
   * ## 失败不影响任何东西
   *
   * 预热是纯优化：解码失败、地址过期、用户切歌，都只是白做一次，
   * 投送时照常走原来的「现解」路径。
   *
   * @param src 音频地址。和 `start()` 的 `src` 是同一套来源。
   * @returns 是否成功预热（`false` 表示跳过或失败，调用方无需处理）。
   */
  prewarm(src: string): Promise<boolean>;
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
  /**
   * 编码用的复用缓冲（f32-planar，声道连续拼接）。
   *
   * 见 `encodeRange` 的说明：每个 AU 新建一份会让 11250 次分配全落在
   * 主线程上。`encode()` 内部会拷走数据，所以复用它不会污染已提交的帧。
   */
  const planar = new Float32Array(SAMPLES_PER_AU * CHANNELS);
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
   *
   * **用一次批量查询，不要逐台 `queueDepth`。**
   *
   * 每 30ms 轮询一次，3 台设备就是 100 次/s 的 IPC 往返，和 WebGL 场景
   * 抢主线程。`queueDepths` 一次拿回所有目标。
   */
  async function waitForDrain(token: number): Promise<void> {
    for (;;) {
      if (token !== loopToken || !running || targetIds.length === 0) return;

      let maxDepth = 0;
      try {
        const depths = await window.sakura.miplay.queueDepths([...targetIds]);
        // 查不到的 id 按 0 算：那台会话可能已经没了，不拖累其余
        for (const id of targetIds) maxDepth = Math.max(maxDepth, depths[id] ?? 0);
      } catch {
        return;
      }
      if (maxDepth <= QUEUE_LOW) return;
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  /**
   * 编码 [startAu, endAu) 这一段，中间按批做背压。
   *
   * ## 复用同一个 AudioData 缓冲
   *
   * 之前每个 AU 都 `new Float32Array(SAMPLES_PER_AU * CHANNELS)`，
   * 一首 5 分钟的歌是 11250 次 8 KB 分配 —— 每 21ms 一次，全落在主线程上，
   * 和 three.js / pixi 的渲染循环抢同一段时间片。
   *
   * 现在复用一份 `planar`。WebCodecs 的 `encode()` 会在内部把数据拷走
   * （规范要求 `AudioData` 可被多次读取），所以下一帧覆盖它不会影响
   * 已经提交的那一帧。
   *
   * 边界：只有「读满 SAMPLES_PER_AU 帧」时才免 `fill(0)`；末帧不足
   * 一个 AU 时必须清零，否则会把上一帧的残留当成有效音频编进去
   * （听起来是末尾一小段杂音）。
   */
  async function encodeRange(token: number, startAu: number, endAu: number): Promise<void> {
    if (!encoder) return;
    /*
     * `pcm` 可能已经被并发的 start() 清空（它开头会 `pcm = []`）。
     * 空数组时 `pcm[pcm.length - 1]` 是 `pcm[-1]` → `undefined`，
     * 下面读 `src.length` 会抛 TypeError，整条管线挂掉。
     */
    if (pcm.length === 0) return;

    const AudioDataCtor = (window as unknown as { AudioData?: WC }).AudioData;
    if (!AudioDataCtor) {
      throw new Error('WebCodecs AudioData 不可用（需要安全上下文）。');
    }

    for (let k = startAu; k < endAu; k++) {
      if (token !== loopToken || !running) return;

      const base = k * SAMPLES_PER_AU;
      /*
       * 本帧实际能读到的帧数：末帧可能不足一个 AU。
       *
       * 取所有声道里最短的那个，保证各声道长度一致——`f32-planar`
       * 要求每个声道占 `SAMPLES_PER_AU` 个槽位，但多出来的部分必须是
       * 静音，不能是上一帧的残留。
       */
      let frames = SAMPLES_PER_AU;
      for (let c = 0; c < CHANNELS; c++) {
        const src = pcm[Math.min(c, pcm.length - 1)];
        if (!src) continue;
        frames = Math.min(frames, Math.max(0, src.length - base));
      }

      if (frames < SAMPLES_PER_AU) {
        // 末帧：整块清零，避免把上一帧的残留编进去
        planar.fill(0);
      }
      for (let c = 0; c < CHANNELS; c++) {
        const src = pcm[Math.min(c, pcm.length - 1)];
        if (!src || frames <= 0) continue;
        planar.set(src.subarray(base, base + frames), c * SAMPLES_PER_AU);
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

  /**
   * 下载并解码整首音频，结果写进 `cachedPcm`。
   *
   * `start()` 和 `prewarm()` 共用这一段——两边必须产出**完全一样**的缓存，
   * 否则预热的成果在投送时命不中，白做一次。
   *
   * @param token 调用方的循环令牌。解码期间被新的 `start()` 取代就放弃
   *              （返回 null），不要把旧歌的 PCM 写进缓存。
   * @returns 解码好的声道数组；被取代时返回 null。
   */
  async function decodeSource(src: string, token: number): Promise<Float32Array[] | null> {
    console.log(`[MiPlay] 读取音频源: ${src.slice(0, 120)}`);
    const res = await fetch(src);
    if (!res.ok) throw new Error(`音频源读取失败: HTTP ${res.status}`);
    const ab = await res.arrayBuffer();
    console.log(`[MiPlay] 音频 ${(ab.byteLength / 1048576).toFixed(1)} MB`);

    /*
     * AudioContext 指定 48kHz，decodeAudioData 会顺手重采样。
     *
     * 解码本身在 Chromium 的音频线程 / worker pool 上跑，不占渲染主线程
     * （真正压主线程的是 `encodeRange` 那个连续编码循环）。
     */
    audioCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
    const t0 = performance.now();
    const audio = await audioCtx.decodeAudioData(ab);
    console.log(
      `[MiPlay] 解码完成 ${Math.round(performance.now() - t0)} ms: ` +
      `${audio.numberOfChannels}ch @ ${audio.sampleRate}Hz, ${audio.length} 帧`,
    );

    if (token !== loopToken) return null;

    const decoded: Float32Array[] = [];
    for (let c = 0; c < CHANNELS; c++) {
      decoded.push(audio.getChannelData(Math.min(c, audio.numberOfChannels - 1)));
    }

    // 存进缓存（seek / 投送时直接用）
    cachedSrc = src;
    cachedPcm = decoded;
    cachedTotalAu = Math.ceil(audio.length / SAMPLES_PER_AU);
    return decoded;
  }

  /**
   * 预热：提前解码，投送时直接命中缓存。
   *
   * 见接口上的说明。三个纪律：
   *
   * 1. **投送中不要预热**：`start()` 正在跑，抢 `cachedSrc` / `cachedPcm`
   *    会把正在用的 PCM 换掉，编码循环读到一半数据变了。
   * 2. **已经有缓存就不重复解**：同一首歌反复预热（歌词到达、元数据补推
   *    都会触发）没有意义，而且每次都吃掉一整份内存峰值。
   * 3. **失败静默**：预热是纯优化，地址过期、网络断、格式不支持都只是
   *    白做一次，投送时照常走「现解」路径。
   */
  async function prewarm(src: string): Promise<boolean> {
    if (running) return false;
    if (cachedSrc === src && cachedPcm.length > 0) return true;

    /*
     * 用当前 `loopToken` 当令牌，但**不递增**它。
     *
     * 递增会废掉正在跑的循环（如果有）；不递增则意味着：
     * `start()` 一旦被调用就会 `++loopToken`，这次预热在解码返回时
     * 发现令牌对不上，自己放弃、不写缓存——正好是我们要的语义。
     */
    const token = loopToken;
    try {
      const decoded = await decodeSource(src, token);
      if (!decoded) {
        console.log('[MiPlay] 预热被投送打断，丢弃');
        return false;
      }
      /*
       * 解码期间可能已经有另一个 `prewarm()` / `start()` 写了别的缓存。
       *
       * `decodeSource` 是在解码**返回之后**才写 `cachedSrc` 的，两个预热
       * 并发时后完成的那个会覆盖前一个。这里再确认一次缓存确实指向
       * 我们这次要的 src——不是的话说明中途被换掉了，本次预热作废。
       *
       * 不这么做的话，缓存里可能留着 A 歌的 PCM 而 `cachedSrc` 被写成 B，
       * 投送 B 时命中缓存却推的是 A 的音频。
       */
      if (cachedSrc !== src) {
        console.log('[MiPlay] 预热期间缓存已被换掉，丢弃');
        return false;
      }
      console.log('[MiPlay] 预热完成，投送时可直接命中 PCM');
      return true;
    } catch (e) {
      console.warn('[MiPlay] 预热失败（不影响投送）:', e);
      return false;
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
    // 又开始用了：取消掉可能已排队的空闲释放，别把正在用的 PCM 清掉
    cancelIdleRelease();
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
       *
       * `prewarm()` 预热过的也命中同一份缓存，投送时不用再等下载解码。
       */
      if (cachedSrc === src && cachedPcm.length > 0) {
        console.log('[MiPlay] 复用已解码 PCM');
        pcm = cachedPcm;
        totalAu = cachedTotalAu;
      } else {
        const decoded = await decodeSource(src, token);
        if (!decoded) return; // 期间被新的 start() 取代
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
         * 3 台设备不是编码 3 次，而是一次编码 3 次入队。
         * AAC 帧是独立可解码单元，同一个 AU 给不同设备完全合法。
         *
         * PTS 也共享同一个值：各设备的 `TIME_OFFSET` 已在 `seekToStart`
         * 里按同一个 `targetMs` 对齐，所以同一个 `ptsUs` 在每台设备上
         * 都对应同一个播放位置。
         *
         * 走 `pushFrameAll` 一次带过目标列表，不要逐台 `pushFrame`：
         * 后者把同一份 AU 在 IPC 上传 N 次（3 台 = 138 次/s）。
         */
        try {
          window.sakura.miplay.pushFrameAll([...targetIds], au, ptsUs);
        } catch (e) {
          console.warn('[MiPlay] pushFrameAll 失败:', e);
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
        //
        // 但整首编完之后管线就闲着，PCM 没必要一直占 115 MB。
        // 排一次延迟释放：切下一首时 `start()` 会取消它，
        // 用户真的退出投放才会真的放掉。
        if (targetIds.length === 0) scheduleIdleRelease();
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
    cancelIdleRelease();
    closeResources();
  }

  /* ---------- PCM 空闲释放 ---------- */

  /** 空闲释放的定时器句柄。 */
  let idleReleaseTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelIdleRelease(): void {
    if (idleReleaseTimer !== null) {
      clearTimeout(idleReleaseTimer);
      idleReleaseTimer = null;
    }
  }

  /**
   * 排一次「空闲后释放 PCM」。
   *
   * ## 为什么需要
   *
   * `decodeAudioData` 只能整首解，一首 5 分钟的歌约 115 MB（2ch × 48kHz ×
   * 300s × 4B），长无损曲 230 MB 起。这份 PCM 为了 seek 复用而常驻
   * （`cachedPcm`），只在 `stop()` 里释放。
   *
   * 但投放中设备全掉线走的是 `setTargets([])`，**不经过 `stop()`** ——
   * 那台设备的 PCM 就一直挂着。加上 4 个 WebGL 场景常驻显存，
   * 8 GB 内存的机器上「投放 + 沉浸式 + 无损长曲」叠加会开始换页，
   * 用户归因不到原因，只会说「这软件用久了就卡」。
   *
   * ## 为什么延迟而不是立刻释放
   *
   * 覆盖「设备掉线后用户马上重投同一首」的场景：立刻释放的话，
   * 重新投送要再走一遍整首下载 + 解码（中转模式下几十秒）。
   * 等一分钟，期间任何一次 `start()` / `setTargets()` 都会取消它。
   */
  function scheduleIdleRelease(): void {
    cancelIdleRelease();
    idleReleaseTimer = setTimeout(() => {
      idleReleaseTimer = null;
      /*
       * 期间又起来了就不释放。
       *
       * 单看 `running` 不够：`setTargets` 可能刚把目标加回来但编码循环
       * 还没跑到第一个检查点。目标非空就说明有人在用这份 PCM。
       */
      if (running || targetIds.length > 0) return;
      if (cachedPcm.length === 0) return;

      console.log(
        `[MiPlay] 空闲 ${Math.round(PCM_IDLE_RELEASE_MS / 1000)} 秒，` +
        `释放已解码 PCM（${cachedPcm.length}ch × ${cachedPcm[0]?.length ?? 0} 帧）`,
      );
      cachedSrc = null;
      cachedPcm = [];
      cachedTotalAu = 0;
      // `pcm` 和 `cachedPcm` 是同一个数组引用，一起清掉
      pcm = [];
    }, PCM_IDLE_RELEASE_MS);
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
     * 但也不能让它永远挂着——排一次空闲释放（期间重新投送会取消）。
     */
    if (targetIds.length === 0) {
      running = false;
      scheduleIdleRelease();
    } else {
      cancelIdleRelease();
    }
    return running;
  }

  return { start, stop, suspend, resume, isRunning, targets, setTargets, prewarm };
}
