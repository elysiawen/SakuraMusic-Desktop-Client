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
   * 把播放器的曲目整理成投送用的元数据。
   *
   * 电视上那张播放卡片靠这些字段：歌名、歌手、专辑、时长、封面。
   * 只给 title/artist 的话卡片几乎是空白的——封面尤其明显。
   *
   * 封面：`album.cover` 是上游给的图片 URL。电视只认 base64，所以要先取回来再编码。
   * 取不到就跳过，不要让整个元数据上报失败。
   */
  async function buildMediaInfo(track: UnifiedTrack): Promise<MiPlayMediaInfo> {
    const info: MiPlayMediaInfo = {
      title: track.title ?? '',
      artist: track.artists?.map((a) => a.name).filter(Boolean).join(' / ') ?? '',
      album: track.album?.name ?? '',
      durationMs: track.durationMs ?? 0,
    };

    const coverUrl = track.album?.cover;
    if (coverUrl) {
      const b64 = await fetchCoverAsBase64(coverUrl);
      if (b64) info.coverBase64 = b64;
    }
    return info;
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
    if (!player.current) return;
    try {
      const info = await buildMediaInfo(player.current);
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
     * seek 时 store 调这里：从目标位置重新解码编码。
     */
    miplay.setAudioRestarter((id, startMs) => {
      const src = currentAudioSrc();
      if (!src) {
        console.warn('[MiPlay] seek 后没有可用音频源');
        return;
      }
      console.log(`[MiPlay] seek 到 ${startMs} ms，重启音频管线`);
      void capture.stop().then(() => {
        void capture.start(id, src, { startS: startMs / 1000 }).catch((e) => {
          console.error('[MiPlay] seek 后音频管线失败:', e);
        });
      });
    });

    // 1. MiPlay 投送启动 → 起音频管线（解码+编码）+ 本机静音
    watch(
      () => miplay.activeId,
      async (id, prev) => {
        if (id && id !== prev) {
          // 本机静音，声音只从电视出
          player.audioElement().muted = true;
          await pushMediaInfo(id);

          const src = currentAudioSrc();
          console.log('[MiPlay] active for', id, 'audioSrc =', src ?? '(none)');
          if (src) {
            /*
             * 从中途投送时，本机播放器可能已经播到第 60 秒了。
             * 这时候要从当前位置开始推，否则电视从 0 播、
             * 本机进度条却在 60 秒，两边永远对不上。
             */
            const startS = player.audioElement().currentTime || 0;
            if (startS > 0.5) {
              console.log(`[MiPlay] 从中途投送，起始位置 ${startS.toFixed(1)}s`);
              void window.sakura.miplay.seekToStart(id, Math.round(startS * 1000));
            }

            // 解码 + 编码 + 推 AU 全在渲染进程，主进程只管打包
            void capture.start(id, src, {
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
        } else if (!id && prev) {
          await capture.stop();
          player.audioElement().muted = false;
          console.log('[MiPlay] released, local unmuted');
        }
      },
    );

    // 2. player play/pause → encoder suspend/resume + session pause/resume
    watch(
      () => player.playing,
      async (playing) => {
        if (!miplay.activeId) return;
        if (playing) {
          if (!lastPlaying) {
            capture.resume();
            await window.sakura.miplay.play(miplay.activeId);
          }
        } else {
          if (lastPlaying) {
            await window.sakura.miplay.pause(miplay.activeId);
            capture.suspend();
          }
        }
        lastPlaying = playing;
      },
    );

    // 3. player 切歌 → 停旧管线、重启编码、重上报元数据
    watch(
      () => player.current?.key,
      async () => {
        const id = miplay.activeId;
        if (!id) return;
        try {
          // 切歌从 0 开始
          await window.sakura.miplay.seekToStart(id, 0);
          await pushMediaInfo(id);

          // 新曲目要重新解码编码
          await capture.stop();
          const src = currentAudioSrc();
          if (src) {
            void capture.start(id, src).catch((e) => {
              console.error('[MiPlay] 切歌后音频管线失败:', e);
            });
          }
        } catch { /* ignore */ }
      },
    );
  }

  async function dispose(): Promise<void> {
    await capture.stop();
    if (miplay.activeId) await miplay.release(miplay.activeId);
  }

  return { init, dispose };
});
