/**
 * 小米妙播「播放器 ↔ 编码管线 ↔ 主进程投送」三段协调器。
 *
 * 接在应用生命周期里初始化一次即可。player store 本身零侵入。
 *
 * 注：Pinia setup store 自动解包 ref/computed，所以 player.current 直接是 UnifiedTrack | null，
 *     不需要 .value。
 */

import { watch } from 'vue';
import { defineStore } from 'pinia';
import { usePlayerStore } from '@/stores/player';
import { useMiPlayStore } from '@/stores/lan/miplay';
import { useMiPlayCapture } from '@/composables/useMiPlayCapture';
import { cachedImage } from '@/utils/cacheImage';
import type { UnifiedTrack } from '@/api/types';
import type { MiPlayMediaInfo } from '@shared/ipc';

export const useMiPlayCoordinator = defineStore('miplay-coordinator', () => {
  const player = usePlayerStore();
  const miplay = useMiPlayStore();
  const capture = useMiPlayCapture();

  let lastPlaying = false;

  /**
   * 本机 `<audio>` 是不是**我们**静音的。
   *
   * 接管投送要静音本机（声音只从设备出），退出时要还回去。但独立播放从不
   * 静音 —— 无条件 `muted = false` 会把用户自己按的静音键一起解掉。
   */
  let mutedByCast = false;

  /**
   * 是否有一轮预热正在跑。
   *
   * 见预热 watcher 里的说明：`audioCache` 会被反复写成 `'full'`，
   * 不去重的话同一首歌会被解码好几次，每次都吃一份 115 MB 峰值。
   */
  let warming = false;

  /**
   * 把播放器的曲目整理成投送用的元数据。
   *
   * 电视上那张播放卡片靠这些字段：歌名、歌手、专辑、时长、封面、歌词。
   * 只给 title/artist 的话卡片几乎是空白的——封面和歌词尤其明显。
   *
   * 封面：`album.cover` 是上游给的图片 URL。电视只认 base64，所以要先取回来再编码。
   * 取不到就跳过，不要让整个元数据上报失败。
   *
   * 歌词：`player.lyric.lrc` 本身就是标准 LRC 文本，直接 base64 就行。
   */
  async function buildMediaInfo(track: UnifiedTrack): Promise<MiPlayMediaInfo> {
    /*
     * 时长优先取**音频元素实测值**，元数据只是兜底。
     *
     * 参考实现 `web_cast.py` 的 `mDuration` 来自
     * `miplay_meta.read_metadata()` 里的 `mf.info.length` / ffprobe，
     * 也就是**音频文件本身的真实时长**，不是平台标称值。
     *
     * 平台元数据经常和实际文件差几百毫秒到几秒（尤其是本地导入的
     * FLAC/APE，平台那边根本没有准确值，只能拿个近似数）。电视用
     * `mDuration` 算歌词的总跨度，时长偏了歌词就整体错位——偏小会
     * 越走越慢，偏大越走越快。
     *
     * `player.duration` 是 `<audio>` 元素解析出来的真实时长
     * （`player.ts:594/598`），比元数据可靠得多。
     *
     * **独立播放时不能读它。** 那时本机 `<audio>` 里是用户自己在听的另一首歌
     * （投送的那首根本没进播放器），照读会把**桌面端那首的时长**推给电视：
     * 用户投一首 3:17 的歌，电视卡片上显示 3:34 —— 正好是本机在放的那首。
     * 进度条按 3:34 画，走到 3:17 就播完了，条还差一截。
     *
     * 独立播放没有 `<audio>` 可用，只能退回投送曲目的元数据时长。它确实不如
     * 实测值准（`checkFinished` 的注释里也提到元数据会偏几百毫秒），但那是
     * **同一首歌**的误差，不会串到别的曲目上；而且主进程判播完用的是「已送出
     * 内容的末端」而不是这个值，偏一点也不影响收尾。
     */
    const solo = miplay.standalone;
    const realSeconds = solo ? 0 : player.duration;
    const durationMs =
      Number.isFinite(realSeconds) && realSeconds > 0
        ? Math.round(realSeconds * 1000)
        : (track.durationMs ?? 0);

    const info: MiPlayMediaInfo = {
      title: track.title ?? '',
      artist: track.artists?.map((a) => a.name).filter(Boolean).join(' / ') ?? '',
      album: track.album?.name ?? '',
      durationMs,
    };

    const coverUrl = track.album?.cover;
    if (coverUrl) {
      const b64 = await fetchCoverAsBase64(coverUrl);
      if (b64) info.coverBase64 = b64;
    }

    const lyrics = buildLyricsBase64(track);
    if (lyrics) info.lyricsBase64 = lyrics;
    return info;
  }

  /**
   * 把当前歌词编码成 `mLrc`（base64 of UTF-8 LRC）。
   *
   * **格式要求**（来自 Python 参考实现 `miplay_lyrics.py`）：
   * `mLrc` 是 base64 编码的**标准 LRC 文本**，不是逐行 JSON。
   * 电视上的音乐 UI 按 `[mm:ss.xx]` 时间戳自己滚动。
   *
   * 我们这边 `player.lyric.lrc` 正好就是这种格式（`api/types.ts` 的
   * `LyricResult.lrc`），所以直接 base64，不需要重新拼。
   *
   * 三个细节：
   *
   * 1. **没有歌词就完全省略这个 key**，不能传空串。
   *    Python 那边注释写得很清楚：
   *    「an empty mLrc makes the TV reserve a lyric area it never fills」
   *    ——空串会让电视留一块永远不填的歌词区。
   *
   * 2. **要带 `[ti:]` / `[ar:]` 头**。电视用它做歌词面板的标题。
   *    上游歌词有时不带元信息头，这里补上。
   *
   * 3. **只用主歌词 `lrc`，不用 `trans` / `roma`**。
   *    `mLrc` 只有一个字段，塞不下翻译。硬拼会让主歌词和翻译混在一起。
   */
  function buildLyricsBase64(track: UnifiedTrack): string | undefined {
    const raw = player.lyric?.lrc?.trim();
    if (!raw) return undefined;

    /*
     * 判断这份歌词是不是「有内容」。
     *
     * 上游偶尔会返回只有元信息头、没有任何正文的歌词
     * （比如只有 `[ti:xxx]`），那种发过去电视上是一片空白。
     */
    const hasTimedLine = /\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/.test(raw);
    if (!hasTimedLine) {
      console.log('[MiPlay] 歌词没有时间标签，跳过');
      return undefined;
    }

    const doc = ensureLrcHeader(canonicalizeLrc(raw), track);
    try {
      // 渲染进程没有 Buffer，手工转 base64（和封面同一套做法）
      const bytes = new TextEncoder().encode(doc);
      let bin = '';
      const CHUNK = 0x8000;
      for (let i = 0; i < bytes.length; i += CHUNK) {
        bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
      }
      const b64 = btoa(bin);
      console.log(`[MiPlay] 歌词 ${doc.split('\n').length} 行，base64 ${b64.length} 字符`);
      return b64;
    } catch (e) {
      console.warn('[MiPlay] 歌词编码失败:', e);
      return undefined;
    }
  }

  /**
   * 把上游歌词规范化成参考实现那样的标准 LRC。
   *
   * 对齐 Python `miplay_lyrics.py` 的 `parse_lrc()` + `lrc_from_lines()`：
   *
   * 1. **展开多时间戳**。`[00:10.00][01:20.00]副歌` 在 LRC 里是
   *    「同一句在两个时间点各唱一次」。电视如果按顺序扫描、只认第一个
   *    标签，后面的重复段就永远不显示；反过来如果它逐个标签走，
   *    又会被后面的乱序时间戳带偏。展开成两行最稳妥。
   *
   * 2. **按时间排序**。上游绝大多数是排好序的，但多时间戳展开之后
   *    必然乱序（`[00:10][01:20]` 展开出的 1:20 那条会排在
   *    后面的 0:30 之前）。不排序，电视的歌词指针会来回跳。
   *
   * 3. **统一成 `[mm:ss.xx]`**。上游有 `[mm:ss]`、`[mm:ss.x]`、
   *    `[mm:ss.xxx]` 几种写法，参考实现一律输出两位小数。
   *    格式不统一时，电视的解析器可能整行忽略——那一段就永远不显示。
   *
   * 4. **应用 `[offset:]`**。参考实现把 offset 加到每个时间戳上，
   *    然后把头部改写成 `[offset:0]`。不这么做的话，电视会自己再
   *    应用一次 offset，整体偏移翻倍。
   *
   * 无时间标签的行（纯文本）原样保留在末尾，参考实现也是这么处理的。
   */
  function canonicalizeLrc(text: string): string {
    const TIME = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
    /** 元信息行（`[ti:]` / `[ar:]` / `[offset:]` 等），原样留在头部。 */
    const metaLines: string[] = [];
    /** 展开后的定时行。 */
    const timed: Array<{ t: number; body: string }> = [];
    /** 没有时间标签的纯文本行。 */
    const untimed: string[] = [];
    /** `[offset:]` 的值（毫秒）。 */
    let offsetMs = 0;

    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;

      const tags = [...line.matchAll(TIME)];
      if (tags.length === 0) {
        /*
         * 没有时间标签。可能是 `[ti:xxx]` 这类元信息，也可能是纯文本。
         *
         * 判据：以 `[` 开头且 `]` 里含 `:`，但不是时间标签。
         */
        const meta = /^\[([a-zA-Z]+):(.*)\]$/.exec(line);
        if (meta) {
          const key = (meta[1] ?? '').toLowerCase();
          if (key === 'offset') {
            const n = Number((meta[2] ?? '').trim());
            offsetMs = Number.isFinite(n) ? n : 0;
            // offset 由我们自己应用到时间戳上，头部稍后重写成 0。
            continue;
          }
          metaLines.push(line);
          continue;
        }
        untimed.push(line);
        continue;
      }

      // 同一行可能带多个时间戳：每个都要展开成独立一行。
      const body = line.replace(TIME, '').trim();
      for (const tag of tags) {
        const minutes = Number(tag[1]);
        const seconds = Number(tag[2]);
        const fraction = tag[3] ? Number(tag[3].padEnd(3, '0')) / 1000 : 0;
        const t = minutes * 60 + seconds + fraction;
        if (Number.isFinite(t)) timed.push({ t, body });
      }
    }

    if (timed.length === 0) return text; // 解析不出任何定时行，原样返回

    // 应用 offset（LRC 约定：正值表示歌词整体提前，所以是加）
    if (offsetMs !== 0) {
      const delta = offsetMs / 1000;
      for (const item of timed) item.t = Math.max(0, item.t + delta);
    }

    timed.sort((a, b) => a.t - b.t);

    const out: string[] = [...metaLines];
    /*
     * 头部补 `[offset:0]`。
     *
     * 已经应用过了，这里必须写 0——写原值的话电视会再应用一次。
     * 参考实现 `lrc_from_lines()` 有个小问题正是这个（它把
     * `meta.get("offset")` 原样写回），我们不复刻。
     */
    if (!/^\[offset:/im.test(out.join('\n'))) out.push('[offset:0]');

    for (const item of timed) {
      const mm = Math.floor(item.t / 60);
      const ss = item.t - mm * 60;
      // 和参考实现同款：`[%02d:%05.2f]` → 秒补零、两位小数
      out.push(`[${String(mm).padStart(2, '0')}:${ss.toFixed(2).padStart(5, '0')}]${item.body}`);
    }
    out.push(...untimed);

    return out.join('\n');
  }

  /**
   * 补上 LRC 元信息头。
   *
   * 上游歌词经常直接以 `[00:12.34]第一句` 开头，没有 `[ti:]` / `[ar:]`。
   * Python 参考实现 `lrc_from_lines()` 会重建一份规范文档，
   * 头部固定带 `ti` / `ar` / `al` / `by` / `offset` 五行。
   *
   * 这里只补缺的，已有就不动——上游给的元信息比我们的准。
   */
  function ensureLrcHeader(lrc: string, track: UnifiedTrack): string {
    const head: string[] = [];
    if (!/^\[ti:/im.test(lrc)) {
      const title = (track.title ?? '').trim();
      if (title) head.push(`[ti:${title}]`);
    }
    if (!/^\[ar:/im.test(lrc)) {
      const artist = (track.artists ?? []).map((a) => a.name).filter(Boolean).join(' / ');
      if (artist) head.push(`[ar:${artist}]`);
    }
    if (!/^\[al:/im.test(lrc)) {
      const album = (track.album?.name ?? '').trim();
      if (album) head.push(`[al:${album}]`);
    }
    if (head.length === 0) return lrc;
    return `${head.join('\n')}\n${lrc}`;
  }

  /**
   * 拉封面并转成裸 base64（电视不接受 data URL 前缀）。
   *
   * 两个坑：
   *
   * 1. **必须走 BFF 代理**。`album.cover` 是上游 CDN 直链，渲染进程直接 fetch 会撞 CORS
   *    （页面的 origin 是 `sakura://app`）。项目里 `cachedImage()` 就是干这个的，
   *    它把 URL 转成 `/media/cover?url=...`，由主进程去取。
   *
   * 2. **要缩到 512px 并转 JPEG**。Python 参考实现就是这么做的
   *    （`scale='min(512,iw)':-2` + `-q:v 4`）。原图动辄几 MB，
   *    电视既不肯收也可能解不动。
   */
  async function fetchCoverAsBase64(url: string): Promise<string | undefined> {
    try {
      const proxied = cachedImage(url);
      console.log('[MiPlay] 拉封面:', proxied.slice(0, 120));

      const res = await fetch(proxied);
      if (!res.ok) {
        console.warn(`[MiPlay] 封面请求失败: HTTP ${res.status}`);
        return undefined;
      }
      const blob = await res.blob();
      console.log(`[MiPlay] 封面 ${blob.size} 字节, ${blob.type || '未知类型'}`);

      const jpeg = await downscaleToJpeg(blob);
      if (!jpeg) {
        console.warn('[MiPlay] 封面缩放失败，放弃');
        return undefined;
      }
      console.log(`[MiPlay] 封面缩放后 ${jpeg.length} 字节`);

      // 渲染进程没有 Buffer，手工转 base64
      let bin = '';
      const CHUNK = 0x8000;
      for (let i = 0; i < jpeg.length; i += CHUNK) {
        bin += String.fromCharCode(...jpeg.subarray(i, i + CHUNK));
      }
      const b64 = btoa(bin);
      console.log(`[MiPlay] 封面 base64 ${b64.length} 字符`);
      return b64;
    } catch (e) {
      console.warn('[MiPlay] 封面拉取异常:', e);
      return undefined;
    }
  }

  /** 封面最长边上限，和 Python 参考实现的 COVER_MAX 一致。 */
  const COVER_MAX = 512;

  /**
   * 把图片缩到最长边 512px 并编码成 JPEG。
   *
   * 用 canvas 做，和 Python 那边调 ffmpeg `-vf scale` 等价。
   * 失败（比如图片解不开）就返回 null，让调用方跳过封面而不是发坏数据。
   */
  async function downscaleToJpeg(blob: Blob): Promise<Uint8Array | null> {
    try {
      const bitmap = await createImageBitmap(blob);
      const scale = Math.min(1, COVER_MAX / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));

      const canvas = new OffscreenCanvas(w, h);
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, w, h);
      bitmap.close?.();

      const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
      return new Uint8Array(await out.arrayBuffer());
    } catch {
      return null;
    }
  }

  async function pushMediaInfo(id: string): Promise<void> {
    /*
     * 独立播放时元数据取投送的那一首，不是播放器当前那一首 ——
     * 两者这时本来就不是同一首歌（本机可能还在放用户自己的歌）。
     */
    const track = miplay.standalone?.track ?? player.current;
    if (!track) return;
    try {
      const info = await buildMediaInfo(track);
      await window.sakura.miplay.setMediaInfo(id, info);
    } catch (e) {
      console.warn('[MiPlay] setMediaInfo failed:', e);
    }
  }

  /**
   * 取当前播放音频的 URL。
   *
   * 渲染进程自己 fetch 这个地址并用 WebCodecs 解码编码，
   * 所以 `blob:` 和 `data:` 也能用——内容就在本进程内存里。
   */
  function currentAudioSrc(): string | undefined {
    try {
      const src = player.audioElement().src;
      return src || undefined;
    } catch {
      return undefined;
    }
  }

  function init(): void {
    /*
     * 让 miplay store 能重启音频管线。
     *
     * 管线住在 composable 里，store 拿不到，所以用回调注入。
     * seek / 切歌都走这里：从目标位置重新解码编码。
     *
     * **不要先 `capture.stop()` 再 `capture.start()`。**
     *
     * `stop()` 会清掉 PCM 缓存（`cachedSrc` / `cachedPcm`），
     * 于是切歌要重新 fetch + `decodeAudioData` 整首歌（36 MB FLAC 约 1 秒），
     * 电视那边还在放上一首，用户看到的就是「切歌不生效，要拖一下进度条才切」。
     *
     * 而拖进度条走的是 `player.seek()` → `miplay.seek()` → 这里，
     * 之前那次缓存还在（因为 `seek()` 不调 stop），所以立刻生效——
     * 这正是「拖一下进度条就切过来了」的原因。
     *
     * `capture.start()` 自己会 `closeResources()`（同步关编码器和 AudioContext）
     * 并取新 token，不需要外部先 stop。缓存也就保住了。
     */
    miplay.setAudioRestarter((ids, startMs) => {
      /*
       * 独立播放时源是投送的那一首，不是本机 `<audio>` 里那首。
       *
       * 卡片上拖进度条 → `miplay.seek()` → 这里重启管线。取错源的话，
       * 用户拖的是电视上那首的进度，重新编码的却是本机正在听的歌。
       */
      const src = miplay.standalone?.src ?? currentAudioSrc();
      if (!src) {
        console.warn('[MiPlay] 重启音频管线时没有可用音频源');
        return;
      }
      console.log(`[MiPlay] 从 ${startMs} ms 重启音频管线（${ids.join(', ')}）`);
      void capture.start(ids, src, { startS: startMs / 1000 }).catch((e) => {
        console.error('[MiPlay] 重启音频管线失败:', e);
      });
    });

    /*
     * 让 miplay store 能挂起 / 恢复编码循环。
     *
     * 接管模式下这件事由下面 `player.playing` 的 watcher 做（用户按的是底栏）。
     * 独立播放时底栏管不到设备，卡片上的播放 / 暂停得自己叫停管线 ——
     * 不挂起来的话，AU 会一直往一个没人消费的队列里灌。
     */
    miplay.setCapturePauser((paused) => {
      if (paused) capture.suspend();
      else capture.resume();
    });

    /*
     * 1. MiPlay 投送启动 → 起音频管线（解码+编码）+ 本机静音
     *
     * 监听 `activeIds` 的**长度和首元素**，而不是整个数组：
     * 多设备时 `activeIds` 会在投放过程中变化（加一台、掉一台），
     * 每次变化都重启管线等于反复从头编码，声音会断续。
     *
     * 真正需要重启的是「从没投 → 有投」和「有投 → 全停」两种状态跃迁。
     * 中途加减设备由 `miplay.castCurrent` / `release` 自己重新 attach，
     * 管线靠 `capture.targets()` 动态读取——见下面的 `syncTargets`。
     */
    watch(
      () => miplay.activeIds.join(','),
      async (joined, prevJoined) => {
        const ids = joined ? joined.split(',') : [];
        const had = !!prevJoined;

        if (ids.length > 0 && !had) {
          /*
           * 独立播放（曲目右键「投送到设备」）和接管的唯一分岔点。
           *
           * `solo` 有值意味着：设备只放这一首，本机播放器继续放它自己的歌。
           * 于是下面三件事全都要反过来 ——
           *   1. **不静音本机**（只有接管才需要，那时两边放的是同一首）；
           *   2. 源取会话里记下的地址，而不是本机 `<audio>.src`；
           *   3. 起点是 0，不是本机播到的位置。
           */
          const solo = miplay.standalone;

          // 本机静音，声音只从设备出（接管模式才需要）
          if (!solo) {
            player.audioElement().muted = true;
            mutedByCast = true;
          } else if (mutedByCast) {
            /*
             * 上一轮接管留下的静音要还回去。
             *
             * 正常顺序是「退出接管 → 本机恢复 → 起独立播放」，但两步挨得
             * 太近时 `activeIds` 的变化可能被合并成一次（空 → 新设备），
             * 收尾那一支就没机会跑，本机会一直静音 —— 用户自己的歌没声音。
             *
             * 还原成**用户自己的静音状态**而不是一律 `false`：用户按过静音
             * 键的话，这里解开等于替他放声音。
             */
            player.audioElement().muted = player.muted;
            mutedByCast = false;
          }

          // 元数据逐台推
          await Promise.all(ids.map((id) => pushMediaInfo(id)));

          const src = solo?.src ?? currentAudioSrc();
          console.log('[MiPlay] active for', ids.join(', '), 'audioSrc =', src ?? '(none)');
          if (src) {
            /*
             * 从中途投送时，本机播放器可能已经播到第 60 秒了。
             * 这时候要从当前位置开始推，否则设备从 0 播、
             * 本机进度条却在 60 秒，两边永远对不上。
             *
             * **所有设备发同一个 startMs**——多设备同步的基础。
             *
             * 独立播放没有「接着本机进度」这回事：`castStandalone` 已经把
             * 设备锚到 0 了，这里再按本机进度重锚就成了「电视从别人的歌
             * 第 60 秒开始放」。
             */
            const startS = solo ? 0 : player.audioElement().currentTime || 0;
            if (!solo && startS > 0.5) {
              console.log(`[MiPlay] 从中途投送，起始位置 ${startS.toFixed(1)}s`);
              const at = Math.round(startS * 1000);
              await Promise.all(
                ids.map(async (id) => {
                  try {
                    await window.sakura.miplay.seekToStart(id, at);
                  } catch { /* 单台失败不影响其余 */ }
                }),
              );
            }

            // 解码 + 编码 + 推 AU 全在渲染进程，主进程只管打包
            void capture.start(ids, src, {
              startS,
              onProgress: (done, total) => {
                if (done % 500 === 0 || done === total) {
                  console.log(`[MiPlay] 编码进度 ${done}/${total}`);
                }
              },
            }).catch((e) => {
              console.error('[MiPlay] 音频管线失败:', e);
            });
          }
        } else if (ids.length === 0 && had) {
          await capture.stop();
          /*
           * 只恢复**自己静音过**的那次。
           *
           * 独立播放从不静音本机，无条件 `muted = false` 会把用户自己按的
           * 静音键也一起解掉 —— 退出投送后声音突然冒出来。
           */
          if (mutedByCast) {
            player.audioElement().muted = false;
            mutedByCast = false;
            console.log('[MiPlay] released, local unmuted');
          }
        } else if (ids.length > 0 && had) {
          /*
           * 投放中设备集合变了（加一台 / 掉一台）。
           *
           * **不重启管线**，只更新目标列表——管线是共享的，
           * 换一批目标而已，重新编码等于让还在放的那台从头开始。
           *
           * 新加的设备需要自己的元数据和时钟锚点，这里补上。
           */
          const prevIds = prevJoined ? prevJoined.split(',') : [];
          const added = ids.filter((id) => !prevIds.includes(id));
          if (added.length > 0) {
            console.log('[MiPlay] 投放中新增设备:', added.join(', '));
            /*
             * 起点按模式取。
             *
             * 接管模式下新设备要「接上本机播到的地方」；独立播放时本机
             * 放的是另一首歌，拿它的 `currentTime` 去锚等于让电视从
             * 一首不相干的歌的第 N 秒开始放。独立播放的起点永远是 0。
             */
            const startS = miplay.standalone ? 0 : player.audioElement().currentTime || 0;
            const at = Math.round(startS * 1000);
            await Promise.all(
              added.map(async (id) => {
                await pushMediaInfo(id);
                try {
                  await window.sakura.miplay.seekToStart(id, at);
                } catch { /* 忽略 */ }
              }),
            );
          }
          /*
           * `setTargets` 返回管线是否还在跑。
           *
           * 通常是在跑的（加设备不重启）。但有一种情况它已经停了：
           * 上一次全退时 `running` 被置假、PCM 缓存却还在，
           * 然后用户又加了一台。这时只换目标不会让循环复活，
           * 得重新 `start()` —— 好在缓存命中，不会重新解码整首。
           */
          const alive = capture.setTargets(ids);
          if (!alive) {
            // 独立播放时源是投送的那一首（见 `setAudioRestarter` 的说明）。
            const src = miplay.standalone?.src ?? currentAudioSrc();
            if (src) {
              const startS = miplay.standalone ? 0 : player.audioElement().currentTime || 0;
              console.log('[MiPlay] 管线已停但目标恢复，重启管线');
              void capture.start(ids, src, { startS }).catch((e) => {
                console.error('[MiPlay] 重启音频管线失败:', e);
              });
            }
          }
        }
      },
    );

    // 2. player play/pause → encoder suspend/resume + session pause/resume
    watch(
      () => player.playing,
      async (playing) => {
        if (miplay.activeIds.length === 0) return;
        /*
         * 独立播放时本机的播放键和这台设备没有关系 —— 用户按底栏是在放
         * 自己的歌。跟着一起挂起 / 恢复，等于「本机暂停，电视也停了」。
         */
        if (miplay.standalone) return;
        if (playing) {
          if (!lastPlaying) {
            capture.resume();
            await miplay.resumePlayback();
          }
        } else {
          if (lastPlaying) {
            await miplay.pausePlayback();
            capture.suspend();
          }
        }
        lastPlaying = playing;
      },
    );
    /*
     * 注意这个 watcher 和切歌的关系。
     *
     * `player.start()` 在推新歌之前会先 `playing.value = false`，
     * 于是这里会 `capture.suspend()`。而新管线的编码循环开头就是
     * `while (suspended) await sleep(50)`——新歌推不出任何 AU，没声音。
     *
     * 解法在 `miplay.playTrack()`：切歌分支里重启管线**之前**
     * 先 `miplay.play(deviceId)`，那会把 `player.playing` 翻回 true，
     * 这个 watcher 随即 `capture.resume()`。
     *
     * 两者顺序不能反，否则 suspend 会落在 resume 之后。
     */

    /*
     * 3. player 切歌 → 重推元数据。
     *
     * **不在这里重启音频管线。**
     *
     * 这个 watcher 在 `next()` 改 index 的瞬间就触发了，那时 `start()`
     * 还在解析新歌地址（`resolvePlay` 要走网络），`element.src` 仍是上一首。
     * 此时重启管线会把**旧歌再编码一遍**推给电视——用户看到的就是
     * 「手动下一首还是这首歌」。
     *
     * 真正的重启由 `miplay.playTrack()` 负责：它在解析完成、`element.src`
     * 已换成新歌之后才被调用。这里只补元数据。
     */
    watch(
      () => player.current?.key,
      async () => {
        const ids = [...miplay.activeIds];
        if (ids.length === 0) return;
        // 独立播放的元数据是投送的那首，本机切歌不该把它改掉。
        if (miplay.standalone) return;
        try {
          await Promise.all(ids.map((id) => pushMediaInfo(id)));
        } catch { /* ignore */ }
      },
    );

    /*
     * 4. 歌词加载完成 → 补推一次元数据。
     *
     * **这一步不能省。** `player.loadLyric()` 是异步的（要请求网关），
     * 而上面两个 watcher 都在它返回之前就跑了：
     *
     *   投送瞬间   → activeIds 变 → pushMediaInfo（此时 lyric.lrc 是空串）
     *   切歌瞬间   → current.key 变 → pushMediaInfo（同上）
     *
     * 结果就是设备永远收不到歌词——封面能显示（它是独立 fetch 的），
     * 歌词却是空的。
     *
     * 这里监听 `player.lyric.lrc`：歌词到了就补推。因为
     * `buildMediaInfo` 每次都重新组装完整元数据（含封面），
     * 重推一次不会丢字段。
     *
     * 只比较 `lrc` 而不比较整个 `lyric` 对象：`trans` / `roma` 也会
     * 一起变，但它们不进 `mLrc`，不必因为它们重推。
     */
    watch(
      () => player.lyric?.lrc,
      async (lrc) => {
        const ids = [...miplay.activeIds];
        if (ids.length === 0) return;
        // 同上：独立播放时设备上那首歌的歌词与本机当前这首无关。
        if (miplay.standalone) return;
        // 歌词被清空（切歌瞬间）时不必推——真正的新歌词随后会到
        if (!lrc) return;
        try {
          await Promise.all(ids.map((id) => pushMediaInfo(id)));
          console.log(`[MiPlay] 歌词已到达，补推元数据（${lrc.length} 字符，${ids.length} 台设备）`);
        } catch { /* ignore */ }
      },
    );

    /*
     * 5. 音频缓存转正 → 预热解码。
     *
     * ## 为什么监听 `audioCache` 而不是起播
     *
     * 投送路径要「整首下载 + 整首解码」才出第一帧。中转模式下 36 MB FLAC
     * 是几十秒、90 MB 高码率无损是两分多钟——这期间设备已经亮起播放卡片
     * 显示歌名封面，但一点声音都没有，用户会认为投送坏了。
     *
     * 预热把这一步挪到用户还在本机听歌的时候做。但**触发时机很关键**：
     *
     *   - 起播瞬间预热 → 本机 `<audio>` 还在流式拉、磁盘上只有半截文件，
     *     预热这一遍等于**第二次全量下载**，服务器上行翻倍、本机播放还卡
     *   - 等 BFF 缓存转正（`audioCache === 'full'`）→ 文件已经完整落盘，
     *     预热只是本地读盘 + 解码，不产生任何网络流量
     *
     * 所以必须等这个信号。它由 `player.probeAudioCache` 异步写入。
     *
     * 离线曲目（`player.offline.has`）本身就是完整文件，`loadTrack` 里
     * 直接置 `audioCache = 'full'`，同一条路径也能命中。
     */
    watch(
      () => player.audioCache,
      (state) => {
        if (state !== 'full') return;
        // 投送中不预热：会和正在跑的编码循环抢 `cachedSrc` / `cachedPcm`
        if (miplay.activeIds.length > 0) return;
        /*
         * 已经有一轮预热在跑就不重复起。
         *
         * `audioCache` 会被 `probeAudioCache` 反复写成 `'full'`（每次
         * 切歌、每次缓存探测），不去重的话同一首歌可能被解码好几次，
         * 每次都吃掉一整份 115 MB 峰值内存。
         *
         * `capture.prewarm()` 自己也会判「同 src 已有缓存就直接返回 true」，
         * 但那个判断发生在解码**之后**的命中检查里；这里在调用之前就挡掉，
         * 连 `fetch` 都不用发。
         */
        if (warming) return;
        const src = currentAudioSrc();
        if (!src) return;
        warming = true;
        void capture
          .prewarm(src)
          .catch(() => { /* 纯优化，失败无所谓 */ })
          .finally(() => { warming = false; });
      },
    );
  }

  async function dispose(): Promise<void> {
    await capture.stop();
    if (miplay.activeIds.length > 0) await miplay.release();
  }

  return { init, dispose };
});
