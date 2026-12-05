/**
 * 小米妙播设备管理器（主进程侧）。
 *
 * 与 CastManager 的关键区别：
 *
 * - Cast 是「设备拉 URL」，manager 维护 session 列表 + renderers 缓存 + TLS 长连接；
 *   MiPlay 是「主进程推 AAC」，一个设备同时只有一个 MiPlaySession（TCP 控制 + 本地 listener + UDP timer）。
 * - Cast 的播放控制（play/pause/seek）是发 SOAP/CASTV2 消息给设备；
 *   MiPlay 是控制我们自己的推流线程（pause 丢帧、resume 从当前时间继续）。
 * - Cast 的设备状态是设备推送（MEDIA_STATUS）；MiPlay 的状态我们自己知道。
 *
 * 所以 manager 只需要：发现 → 缓存 → cast（启动 session）→ 控制（session 方法）→ release。
 */

import { scanMiPlayServices, CONTROL_PORT } from './discovery.js';
import { MiPlaySession, type MiPlaySessionStatus } from './session.js';
import { localIPv4Addresses } from '../localNet';
import type { MiPlayMediaInfo } from '../../../shared/ipc.js';

/** 暴露给 renderer 的设备信息（没有 host 就是还没扫到/离线）。 */
export interface MiPlayRendererInfo {
  /** 唯一 id：host（设备稳定 IP）。 */
  id: string;
  name: string;
  model: string;
  /** 设备 IP（可直接连 8899）。 */
  host: string;
  controlPort: number;
  source: 'mdns' | 'port-scan';
}

export interface MiPlayRuntimeStatus extends MiPlaySessionStatus {
  /** 对应设备 id。 */
  id: string;
}

export class MiPlayManager {
  /** 缓存：host → info。 */
  private cache = new Map<string, MiPlayRendererInfo>();
  /** 活跃会话：host → session。 */
  private sessions = new Map<string, MiPlaySession>();
  /** mDNS 扫描硬错误（EADDRINUSE 等）。 */
  error = '';

  /** 一轮扫描（给「点一下」用）。 */
  async discover(timeoutMs = 2500): Promise<MiPlayRendererInfo[]> {
    const { speakers, error } = await scanMiPlayServices(timeoutMs);
    this.error = error;

    for (const s of speakers) {
      const existing = this.cache.get(s.host);
      const info: MiPlayRendererInfo = {
        id: s.host,
        name: existing?.name || s.name,
        model: existing?.model || s.model,
        host: s.host,
        controlPort: CONTROL_PORT,
        source: s.serviceType === 'mi-connect' || s.serviceType === 'lyra' ? 'mdns' : 'port-scan',
      };
      if (!existing || (s.name && s.name !== s.host)) {
        // mDNS 扫到了更好的名字就更新（端口扫描兜底只有 IP）
        info.name = s.name;
        info.model = s.model;
        info.source = s.advertisesMiPlay ? 'mdns' : existing?.source ?? 'port-scan';
      }
      this.cache.set(s.host, info);
    }

    return [...this.cache.values()];
  }

  /** 已发现的设备（不扫，直接返回缓存）。 */
  known(): MiPlayRendererInfo[] {
    return [...this.cache.values()];
  }

  /** 按 id（host）取。 */
  get(id: string): MiPlayRendererInfo | undefined {
    return this.cache.get(id);
  }

  /** 手动加一台（用户输 IP）。 */
  addByAddress(address: string): MiPlayRendererInfo {
    const trimmed = address.trim();
    const existing = this.cache.get(trimmed);
    if (existing) return existing;
    const info: MiPlayRendererInfo = {
      id: trimmed,
      name: trimmed,
      model: 'MiPlay',
      host: trimmed,
      controlPort: CONTROL_PORT,
      source: 'port-scan',
    };
    this.cache.set(trimmed, info);
    return info;
  }

  /** 清理（应用退出时）。 */
  clear(): void {
    for (const s of this.sessions.values()) s.stop();
    this.sessions.clear();
    this.cache.clear();
  }

  /* ---------- 投送 ---------- */

  /**
   * 发起投送（启动 MiPlaySession）。
   *
   * `audioSrc` 只作记录：解码和编码都在渲染进程（WebCodecs）做，
   * 主进程负责把 AU 打包成 TS/RTP 推给电视。
   */
  async cast(
    id: string,
    audioSrc?: string,
    audioHeaders?: Record<string, string>,
  ): Promise<MiPlayRuntimeStatus> {
    const info = this.cache.get(id);
    if (!info) throw new Error(`设备 ${id} 未发现，请先扫描或手动添加`);

    /*
     * 先注册会话，再启动。
     *
     * 顺序不能反。`session.start()` 要跑完整套握手（0x0028 → 0x1403）
     * 加上反向连接和 RTSP，通常两三秒。这期间如果 `sessions` 里还没有它，
     * `status()` 会返回 null → 渲染侧 `refresh()` 返回 false →
     * 轮询失败计数每 1.5 秒加一，五次之后就 `detachRemote()`，
     * 把 `remote` 清空、声音退回本机。
     *
     * 用户看到的是：手动切歌后歌名封面都换好了，但声音从电脑出来。
     *
     * 先 `set` 进去，`status()` 在握手期间就能返回 `bootstrapping` 状态，
     * 轮询不会失败。
     */
    const existing = this.sessions.get(id);
    if (existing) existing.stop();

    const session = new MiPlaySession(info.host, { audioSrc, audioHeaders });
    this.sessions.set(id, session);

    try {
      await session.start();
    } catch (e) {
      // 起不来就摘掉，别在表里留一个坏会话让轮询一直读到错误状态
      this.sessions.delete(id);
      throw e;
    }

    return { ...session.status, id };
  }

  /** 获取活跃会话的状态（非投放设备返回 null）。 */
  status(id: string): MiPlayRuntimeStatus | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    return { ...s.status, id };
  }

  /** renderer 侧 WebCodecs 编码完成的 AAC AU 推进来。 */
  pushFrame(id: string, aac: Buffer, ptsUs: number): void {
    const s = this.sessions.get(id);
    if (!s) return;
    s.pushAu({ captureUs: ptsUs, aac });
  }

  /**
   * 待发 AU 数，供渲染进程做背压。
   *
   * 渲染进程编码一首歌只要两三秒，主进程按 46 AU/秒往外送。
   * 没有这个反馈，渲染进程几秒内就能把队列灌爆。
   */
  queueDepth(id: string): number {
    return this.sessions.get(id)?.queueDepth ?? 0;
  }

  /**
   * 渲染侧编码结束（这首没有更多 AU 了）。
   *
   * 主进程据此判断播完，播完才能让渲染侧切下一首。
   */
  markSourceEnded(id: string): void {
    this.sessions.get(id)?.markSourceEnded();
  }

  /* ---------- 播放控制 ---------- */

  pause(id: string): void { this.sessions.get(id)?.pausePlayback(); this.sessions.get(id)?.pauseSocket(); }
  resume(id: string): void { this.sessions.get(id)?.resumePlayback(); this.sessions.get(id)?.resumeSocket(); }
  setVolume(id: string, level: number): void { this.sessions.get(id)?.setVolume(level); }
  setMuted(id: string, muted: boolean): void { this.sessions.get(id)?.setVolume(muted ? 0 : 80); }
  seekToStart(id: string, startMs = 0): void { this.sessions.get(id)?.seekToStart(startMs); }
  setMediaInfo(id: string, titleOrInfo: string | MiPlayMediaInfo, artist?: string): void {
    this.sessions.get(id)?.setMediaInfo(titleOrInfo, artist);
  }

  async release(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (s) {
      s.stop();
      this.sessions.delete(id);
    }
  }

  /** 当前所有活跃会话。 */
  activeIds(): string[] { return [...this.sessions.keys()]; }

  /** 本机可用 IPv4。 */
  localAddresses(): Array<{ address: string; iface: string }> {
    return localIPv4Addresses().map(({ address, iface }) => ({ address, iface }));
  }
}
