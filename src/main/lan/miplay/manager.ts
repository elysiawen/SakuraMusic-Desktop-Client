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

import { scanMiPlayServices, CONTROL_PORT, type MiPlaySpeaker } from './discovery.js';
import { MiPlaySession, type MiPlaySessionStatus } from './session.js';
import { ControlSession, DEFAULT_IDENTITY } from './control.js';
import { localIPv4Addresses } from '../localNet';
import type { MiPlayMediaInfo } from '../../../shared/ipc.js';

/** 暴露给 renderer 的设备信息（没有 host 就是还没扫到/离线）。 */
export interface MiPlayRendererInfo {
  /** 唯一 id：host（设备稳定 IP）。 */
  id: string;
  /**
   * mDNS 名字（如 `SoundFlow-Pad`）。端口扫描兜底时是 IP。
   *
   * 这是**协议层**的名字，不一定是用户认得的。
   */
  name: string;
  /** 硬件型号。端口扫描/手动添加时是空串（不知道）。 */
  model: string;
  /** 设备 IP（可直接连 8899）。 */
  host: string;
  controlPort: number;
  source: 'mdns' | 'port-scan';
  /**
   * 用户在米家里起的名字（`GET_DEVICE_INFO` 的 `miName`）。
   *
   * 发现阶段就会去查（`ControlSession.fetchDeviceInfo`），比 `name` 更贴近
   * 用户认知——卡片标题优先显示它。查不到就是 `undefined`。
   */
  miName?: string;
  /** 米家房间名（`roomName`）。 */
  roomName?: string;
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

  /**
   * 设备侧状态变化回调（目前只有音量）。
   *
   * 由 IPC 层挂上，用来把变化**立刻**推给渲染进程。
   * 不挂也能用，只是渲染侧要靠 1.5 秒轮询才看到变化。
   */
  onDeviceVolumeChanged?: (id: string, volume: number) => void;

  /**
   * 会话异常结束回调（设备退出、socket 断开、握手失败）。
   *
   * 由 IPC 层挂上，把原因推给渲染进程弹 toast。
   *
   * 不挂也能用——渲染侧的 1.5 秒轮询读到 `phase: 'stopped'` 后会
   * 自己收尾。但那样用户只看到「突然停了」，不知道为什么。
   *
   * @param id     设备 id
   * @param reason 给用户看的原因（「设备已断开」/「连接被重置」）
   */
  onSessionEnded?: (id: string, reason: string) => void;

  /**
   * 取当前设备名（`设置 → 设备名` 那一栏）。
   *
   * 电视/音箱的投送卡片上显示的就是这个名字。之前写死成
   * `'Sakura Desktop'`，用户在设置里改了名字对局域网投送不起作用，
   * 两个名字是两套东西。
   *
   * 用回调而不是构造时传值：`MiPlayManager` 是模块级单例，
   * 构造发生在配置加载之前，而且用户随时可能在设置里改名。
   * 每次建会话时现取，才能拿到最新值。
   */
  deviceName?: () => string;

  /**
   * 一台设备就绪时的回调（增量发现）。
   *
   * 由 IPC 层挂上，用来把设备**立刻**推给渲染进程。
   * 不挂也能用，只是要等整轮扫描结束才看得到设备。
   */
  onDeviceFound?: (info: MiPlayRendererInfo) => void;

  /**
   * 把一条 speaker 合并进缓存，返回合并后的 info。
   *
   * 抽出来是因为两条路径都要用：`discover()` 的收尾合并，
   * 以及扫描过程中的增量上报（`onSpeaker`）。
   */
  private absorb(s: MiPlaySpeaker): MiPlayRendererInfo {
    const existing = this.cache.get(s.host);
    const info: MiPlayRendererInfo = {
      /*
       * **先继承上轮查到的真名，再覆盖扫描能给的字段。**
       *
       * 之前这里从零重建对象，`miName` / `roomName` 全丢。后果是：
       *
       *   1. 下面 `!r.miName` 的过滤条件重新成立 → **每轮扫描都对每台
       *      设备再开一条 8899 控制连接**（`fetchDeviceInfo`，1.2s 超时）；
       *   2. 若这次 `fetchDeviceInfo` 失败（设备正忙、刚好在投送边缘），
       *      卡片标题从「客厅电视」退回成 IP；
       *   3. 和「设备同一时间只接受一个控制连接」的约束直接冲突。
       */
      ...existing,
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
    return info;
  }

  /** 一轮扫描（给「点一下」用）。 */
  async discover(timeoutMs = 2500): Promise<MiPlayRendererInfo[]> {
    /*
     * 增量上报：mDNS 一有设备就推，不等端口扫描跑完。
     *
     * 端口扫描要 5 秒（/24 网段 254 个地址），而 mDNS 应答通常几十毫秒
     * 就到齐。之前两者一起 `Promise.all` 等，用户必须等满 5 秒才能看到
     * 任何设备——哪怕 mDNS 早就报上来了。
     *
     * 回调里做两件事：写缓存 + 通知渲染侧。同一台设备可能被报多次
     * （mDNS 先给 IP 名、TXT 晚到再给真名），渲染侧按 id 合并即可。
     */
    const seen = new Set<string>();
    const { speakers, error } = await scanMiPlayServices(timeoutMs, (s) => {
      const info = this.absorb(s);
      /*
       * 只在**第一次见到这台**、或名字变好时上报。
       *
       * 设备会周期广播，每条都推会让界面反复重渲染同一张卡片。
       * 判据用「之前没报过 或 名字变了」——名字是用户唯一看得出的变化。
       */
      const key = `${info.id}|${info.name}|${info.miName ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      this.onDeviceFound?.(info);
    });
    this.error = error;

    for (const s of speakers) this.absorb(s);

    /*
     * 补齐设备真名（`miName` / `roomName`）。
     *
     * 端口扫描发现的设备没有 mDNS TXT，名字只能是 IP——卡片上显示
     * `192.168.50.146`，用户认不出是哪台。`GET_DEVICE_INFO(0x001e)`
     * 在 legacy 明文阶段就能查，不需要投送。
     *
     * 三条约束：
     *   1. **跳过正在投送的设备**——设备同一时间只接受一个控制连接，
     *      另开一条会把投送会话踢掉。
     *   2. **并发查**，但限制在设备数量级（局域网里通常个位数）。
     *   3. **超时短**（1200ms），查不到就用 mDNS 名字兜底，不能拖慢扫描。
     *
     * 参考：cozyting `device_catalog.rs:277` 的 `should_query_mi_name`，
     * 规则一致（跳过 active_cast_ids、只在没缓存名字时查）。
     */
    const activeIds = new Set(this.sessions.keys());
    const targets = [...this.cache.values()].filter(
      (r) => !activeIds.has(r.id) && !r.miName,
    );
    if (targets.length > 0) {
      await Promise.all(
        targets.map(async (r) => {
          const meta = await ControlSession.fetchDeviceInfo(r.host, 1200);
          if (!meta) return;
          /*
           * 只写回缓存，不在这里改 `name` 字段。
           *
           * `name` 是 mDNS 名字（如 `SoundFlow-Pad`），是协议层的稳定标识；
           * `miName` 是用户在米家里起的名字（如「客厅电视」），更贴近用户认知。
           * 两者都留着，由渲染侧按优先级挑——见 MiPlayDeviceCard 的 displayName。
           */
          const cur = this.cache.get(r.host);
          if (!cur) return;
          const enriched: MiPlayRendererInfo = {
            ...cur,
            miName: meta.miName,
            roomName: meta.roomName,
            model: cur.model || meta.model || '',
          };
          this.cache.set(r.host, enriched);
          /*
           * **补到真名就立刻推一次。**
           *
           * 不推的话，用户先看到的是 IP 名（mDNS 没覆盖的那批），
           * 要等 `discover()` 整个返回、渲染侧 `renderers.value = found`
           * 整体替换后才会变成真名——那是 2.5s 扫描窗口 + 1.2s 查询
           * 超时之后，接近 4 秒。
           *
           * 增量发现的意义就是「早知道早显示」，真名同样该早显示。
           */
          if (meta.miName) {
            try {
              this.onDeviceFound?.(enriched);
            } catch {
              // 回调出错不影响扫描
            }
            console.log(`[miplay] ${r.host} 真名: ${meta.miName}${meta.roomName ? ` @ ${meta.roomName}` : ''}`);
          }
        }),
      );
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
      /*
       * 空串 = **不知道型号**，不要填 'MiPlay'。
       *
       * 'MiPlay' 是**协议名**，不是硬件型号。填在这里会让卡片副标题
       * 显示成「MiPlay · 192.168.50.146」，用户看不出是什么设备。
       *
       * 真正的型号要投送后发 `GET_DEVICE_INFO(0x001e)` 才知道。
       */
      model: '',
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

    const session = new MiPlaySession(info.host, {
      audioSrc,
      audioHeaders,
      /*
       * 源端身份：把设置里的设备名带上。
       *
       * `sourceName` 会出现在两处——握手后的
       * `SET_LOCAL_DEVICE_INFO(0x0058)`，以及 `SET_MEDIA_INFO` 的
       * `mSourceName`。电视的投送卡片显示的就是它。
       *
       * 取不到（或为空）就退回默认值，不要让投送因为一个名字失败。
       */
      identity: {
        ...DEFAULT_IDENTITY,
        sourceName: this.deviceName?.()?.trim() || DEFAULT_IDENTITY.sourceName,
      },
      /*
       * 设备侧改音量 → 立刻推给渲染进程。
       *
       * 不挂这个回调的话，渲染侧只能靠 1.5 秒轮询，用户会觉得
       * 「设备上调了，客户端半天不动」。
       */
      onVolumeChanged: (volume) => {
        this.onDeviceVolumeChanged?.(id, volume);
      },
      /*
       * 设备断开（socket 层）→ 推给渲染进程弹 toast。
       *
       * 不挂的话，用户只看到「突然停了」，不知道是电视退出了还是
       * 我们的 bug。挂上之后至少有一句「设备已断开连接」。
       */
      onEnded: (reason) => {
        /*
         * **只删自己。**
         *
         * 不加身份校验的话，一个已经被替换掉的旧会话（并发 cast 时
         * 被 `existing.stop()` 停掉的那条）断开时会把表里那条健康的
         * 新会话删掉——之后 `status()` 返回 null，播放/暂停/音量全变成
         * 空操作，界面却还显示「投放中」。
         */
        if (this.sessions.get(id) === session) this.sessions.delete(id);
        this.onSessionEnded?.(id, reason);
      },
    });
    this.sessions.set(id, session);

    try {
      await session.start();
    } catch (e) {
      /*
       * 起不来就摘掉，但**只摘自己**。
       *
       * 并发场景：A 先 `set(id, A)` 然后 `await A.start()`；B 进来看到
       * `existing = A`，`A.stop()` 后 `set(id, B)`。A 的 `start()` 因
       * socket 被销毁而 reject → 这里若无条件 `delete(id)` 就删掉了 B，
       * 接着 B 的 `start()` 成功却走到下面 `!has(id)` 的检查，
       * 报出误导性的「设备在握手过程中断开」。
       */
      if (this.sessions.get(id) === session) this.sessions.delete(id);
      throw e;
    }

    /*
     * 握手期间设备就退了。
     *
     * `onEnded` 已经把会话从表里摘掉，但 `start()` 正常返回了——
     * 这时候不能报「投送成功」，否则渲染侧会挂一个死会话，
     * 卡片显示「投送中」但设备上什么都没发生。
     */
    if (!this.sessions.has(id)) {
      throw new Error('设备在握手过程中断开');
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
   * 同一帧 AU 广播给多台设备。
   *
   * 编码只做一次、AU 复用（多设备共享一条管线）。每个会话各自入队，
   * 队列互相独立——一台设备网络慢不会拖累其余。
   *
   * Buffer 共享同一个引用：`pushAu` 只把引用放进队列，不修改内容。
   */
  pushFrameAll(ids: readonly string[], aac: Buffer, ptsUs: number): void {
    for (const id of ids) {
      const s = this.sessions.get(id);
      if (s) s.pushAu({ captureUs: ptsUs, aac });
    }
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
  /**
   * 静音 / 取消静音。
   *
   * 逻辑在 session 里：它要记住静音前的音量才能正确还原。
   * 这里只转发——之前写成 `setVolume(muted ? 0 : 80)`，
   * 取消静音固定回到 80，用户调好的 56 会被冲掉。
   */
  setMuted(id: string, muted: boolean): void { this.sessions.get(id)?.setMuted(muted); }
  /**
   * 把一台设备重锚到指定位置。
   *
   * @param startMs  曲目内的起始位置（毫秒）
   * @param anchorUs 统一时间锚点（主进程 `performance.now() * 1000` 基准）。
   *                 多设备同步时所有设备传**同一个值**，各自的
   *                 `TIME_OFFSET` 就会完全相同，播放位置也就对齐了。
   *                 不传则退回「各自取当前时刻」，那是单设备的行为。
   */
  seekToStart(id: string, startMs = 0, anchorUs?: number): void {
    this.sessions.get(id)?.seekToStart(startMs, anchorUs);
  }

  /**
   * 批量重锚：所有设备用同一个锚点、同一个位置。
   *
   * 逐个 `seekToStart` 而不走批量接口的话，调用方得自己保证
   * 锚点一致——这里收口成一次调用，避免调用方漏传。
   *
   * 单台失败不影响其余：多设备场景下，一台掉线不该拖垮整个组。
   */
  seekAllToStart(ids: string[], startMs: number, anchorUs: number): void {
    for (const id of ids) {
      try {
        this.seekToStart(id, startMs, anchorUs);
      } catch (err) {
        console.warn(`[miplay] 重锚失败 (${id}):`, err);
      }
    }
  }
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
