import { scanMdnsService, watchMdnsService, type MdnsService, type MdnsWatcher } from './mdns.js';
import { scanCastPorts, fetchCastName } from './portScan.js';
import { CastSession, type CastDevice, type CastStatus } from './session.js';
import { resolvePlayable, type CastableTrack } from '../playable.js';

/**
 * Cast 设备管理。
 *
 * 和 `RendererManager` 的结构刻意保持一致（发现 → 缓存 → 会话），
 * 这样界面层可以用同一套写法渲染两种设备。
 *
 * 与 DLNA 的一个关键差异：Cast 的控制是一条**长连接**，不是每次请求都新建。
 * 所以这里除了设备缓存，还要管会话——连接断了要能重建，退出投放要能干净关掉。
 */

/** mDNS 服务类型。 */
const SERVICE = '_googlecast._tcp.local';

/** Cast 的固定控制端口。 */
const CAST_PORT = 8009;

/** 设备描述缓存多久失效。Cast 的 mDNS TTL 通常 120 秒，这里给足余量。 */
const DEVICE_TTL_MS = 10 * 60 * 1000;

interface CachedDevice {
  device: CastDevice;
  seenAt: number;
}

/** 一台 Cast 设备的对外描述（IPC 用）。 */
export interface CastRendererInfo {
  id: string;
  name: string;
  model: string;
  host: string;
  port: number;
}

/** 把 mDNS 结果转成对外描述。 */
function toInfo(service: MdnsService): CastRendererInfo | null {
  // TXT 里的 id 是设备的稳定标识；没有就退化成地址。
  const id = service.txt.id || `${service.address}:${service.port}`;
  const name = service.txt.fn || service.instance || service.host;
  const model = service.txt.md || 'Google Cast';
  return { id, name, model, host: service.address, port: service.port };
}

export class CastManager {
  private cache = new Map<string, CachedDevice>();
  private watcher: MdnsWatcher | null = null;
  /** 当前活跃的会话，key 是设备 id。 */
  private sessions = new Map<string, CastSession>();
  /** 正在投放的设备 id。 */
  private activeId: string | null = null;
  /** 最近一次投送的曲目，用于界面显示。 */
  private activeTrack: CastableTrack | null = null;

  /** 最近一次监听失败的原因（端口占用等）。空串表示正常。 */
  private listenError = '';

  /**
   * 会话异常结束回调（设备退出、socket 断开）。
   *
   * 由 IPC 层挂上，把原因推给渲染进程弹 toast。
   * 不挂也能用——渲染侧轮询会发现设备没了，但用户不知道原因。
   */
  onSessionEnded?: (id: string, reason: string) => void;

  /** 开始监听通告。关掉时必须调 stopWatching。 */
  startWatching(): void {
    if (this.watcher) return;
    this.listenError = '';
    this.watcher = watchMdnsService(
      { service: SERVICE },
      (service) => {
        const info = toInfo(service);
        if (!info) return;
        this.cache.set(info.id, { device: info, seenAt: Date.now() });
      },
      (error) => {
        // 5353 被占用时收不到任何设备。记下来让界面能说明原因，
        // 而不是让用户以为「局域网里真的没有设备」。
        this.listenError = error.message.includes('EADDRINUSE')
          ? 'mDNS 端口 5353 被占用（可能开着 Bonjour 或系统 mDNS 服务）'
          : `mDNS 监听失败：${error.message}`;
      },
    );
  }

  /** 监听失败的原因；正常时为空串。 */
  get error(): string {
    return this.listenError;
  }

  stopWatching(): void {
    this.watcher?.stop();
    this.watcher = null;
  }

  /**
   * 扫一轮。
   *
   * 两路并行：
   *
   * 1. **mDNS**（2.5 秒窗口）：能拿到设备名、型号、真实 id，这是首选；
   * 2. **8009 端口扫描**：给不广播 `_googlecast._tcp` 的设备兜底。
   *
   * 第 2 路不是可选的优化，而是必需的：实测那台小米电视只广播
   * AirPlay / RAOP，一条 googlecast 记录都没有，但 8009 完全可用。
   * 只靠 mDNS 的话它永远不出现，用户会以为局域网里没有可投放设备。
   *
   * 两路并发发起，端口扫描的结果只用来**补充** mDNS 已经找到的地址，
   * 不会覆盖它们的名字/型号——mDNS 那边的元数据更准。
   */
  async discover(timeoutMs = 2500): Promise<CastRendererInfo[]> {
    /*
     * **并发去重。**
     *
     * 两轮 discover 同时跑会各自 `bind(5353)`。而 `mdns.ts` 的注释
     * 自己写了：Windows 上多个 socket 绑同一 UDP 端口时，组播分发
     * 不保证每个 socket 都收到，后绑的会抢走前面的——于是**正在跑的
     * 那一轮可能一个包都收不到**，返回空列表。同时 254 个地址的
     * 端口扫描会跑两份（508 个并发 socket）。
     *
     * 触发场景很常见：面板快速开关、按钮被连点两下。
     *
     * DLNA 侧早就有这个保护（`RendererManager.discovering`），Cast 漏了。
     */
    if (this.discovering) return this.discovering;

    const task = this.runDiscover(timeoutMs).finally(() => {
      this.discovering = null;
    });
    this.discovering = task;
    return task;
  }

  /** 正在跑的那一轮扫描；用于并发去重。 */
  private discovering: Promise<CastRendererInfo[]> | null = null;

  private async runDiscover(timeoutMs: number): Promise<CastRendererInfo[]> {
    /*
     * 端口扫描的预算比 mDNS 窗口稍长一点：它是兜底路径，
     * 不能让「mDNS 2.5 秒就回来、扫描还在跑」变成用户眼里的卡顿，
     * 但也不能太短——/24 扫完在正常家用网里大约 1~3 秒。
     */
    const portScan = scanCastPorts({ timeoutMs: timeoutMs + 1500 }).catch(() => [] as string[]);

    const result = await scanMdnsService(SERVICE, timeoutMs);
    // 监听没起来时把原因记下来：界面要能区分「没设备」和「端口被占用」。
    if (result.error) this.listenError = result.error;
    else if (this.listenError.startsWith('mDNS 端口')) this.listenError = '';

    for (const service of result.services) {
      const info = toInfo(service);
      if (!info) continue;
      this.cache.set(info.id, { device: info, seenAt: Date.now() });
    }

    /*
     * 补上端口扫描找到、但 mDNS 没报的地址。
     *
     * 按 host 去重：mDNS 已经给出某台设备时，扫描到同一个 IP 不该
     * 再生成一个「只有 IP 没有名字」的重复条目。
     */
    const knownHosts = new Set([...this.cache.values()].map((entry) => entry.device.host));
    for (const host of await portScan) {
      if (knownHosts.has(host)) continue;
      /*
       * 取一次真实名字：只显示 IP 的话用户认不出是哪台电视。
       * 拿不到就退回 IP——名字只是友好度，不影响能不能投。
       */
      const name = await fetchCastName(host);
      const info: CastRendererInfo = {
        id: `${host}:${CAST_PORT}`,
        name: name ?? host,
        model: 'Google Cast',
        host,
        port: CAST_PORT,
      };
      this.cache.set(info.id, { device: info, seenAt: Date.now() });
      knownHosts.add(host);
    }

    return this.known();
  }

  /** 当前已知的设备，顺带清掉过期条目。 */
  known(): CastRendererInfo[] {
    const now = Date.now();
    const out: CastRendererInfo[] = [];
    for (const [id, entry] of this.cache) {
      if (now - entry.seenAt > DEVICE_TTL_MS) {
        this.cache.delete(id);
        continue;
      }
      out.push(entry.device);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }

  get(id: string): CastRendererInfo | null {
    return this.cache.get(id)?.device ?? null;
  }

  /**
   * 手动按地址添加。
   *
   * mDNS 被交换机过滤时（很多企业网会），用户只能自己填 IP。
   * Cast 的端口固定 8009，所以只填地址就够。
   */
  addByAddress(raw: string): CastRendererInfo {
    const trimmed = raw.trim();
    const [host, portText] = trimmed.split(':');
    const port = portText ? Number(portText) : 8009;
    const info: CastRendererInfo = {
      id: `${host}:${port}`,
      name: host,
      model: 'Google Cast',
      host,
      port: Number.isFinite(port) && port > 0 ? port : 8009,
    };
    this.cache.set(info.id, { device: info, seenAt: Date.now() });
    return info;
  }

  /** 清空设备缓存（关掉开关时用）。 */
  clear(): void {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    this.cache.clear();
    this.activeId = null;
    this.activeTrack = null;
  }

  /**
   * 正在建立中的会话。
   *
   * `sessionFor` 里 `await session.connect()` 会**让出事件循环**，
   * 这期间同一个设备 id 的第二次调用会看到 `sessions` 里还没有条目，
   * 于是各建一条 TLS 连接。后一个 `sessions.set` 覆盖前一个，
   * 前一条连接和它的心跳定时器就再没人关了。
   *
   * 表现：连点两下「投放」→ 泄漏一条 TLS 连接 + 一个永不停止的
   * 5 秒心跳；两次 LAUNCH 让电视重复加载接收器界面；被覆盖的旧会话
   * 稍后断开时还会把新会话从 map 里删掉（`onDisconnect` 不校验身份），
   * 之后所有控制指令都变成空操作。
   *
   * 用一张 in-flight 表去重：同一个 id 的并发调用共享同一个 Promise。
   */
  private readonly pending = new Map<string, Promise<CastSession>>();

  /** 取（或建立）到某台设备的会话。 */
  private async sessionFor(id: string): Promise<CastSession> {
    const existing = this.sessions.get(id);
    if (existing && !existing.isClosed) return existing;

    const inFlight = this.pending.get(id);
    if (inFlight) return inFlight;

    const task = this.openSession(id).finally(() => {
      this.pending.delete(id);
    });
    this.pending.set(id, task);
    return task;
  }

  private async openSession(id: string): Promise<CastSession> {
    const info = this.get(id);
    if (!info) throw new Error('设备不在列表里，请先扫描局域网');

    const session = new CastSession(
      {
        id: info.id,
        name: info.name,
        model: info.model,
        host: info.host,
        port: info.port,
      },
      /*
       * 设备断开 → 摘掉会话并推给渲染进程。
       *
       * 必须在构造时传入：`connect()` 期间的断开也要能收到。
       *
       * **只删自己。** 不加这个校验的话，一个已经被替换掉的旧会话
       * 断开时会把 map 里那条健康的新会话删掉——之后 `status()`
       * 返回 null，播放/暂停/音量全变成空操作，界面却还显示「投放中」。
       */
      (reason) => {
        if (this.sessions.get(id) === session) this.sessions.delete(id);
        this.onSessionEnded?.(id, reason);
      },
    );

    /*
     * `connect()` 成功但 `launch()` 失败时**必须把连接关掉**。
     *
     * `connect()` 已经把 socket 设好、心跳也起来了。`launch()` 抛错后
     * 这个 session 既没进 `sessions`，也没有任何引用能再关它——
     * 连接和定时器就永久泄漏，设备侧接收器连接一直挂着。
     * 下次投放还会再建一条，逐次累积。
     */
    try {
      await session.connect();
      await session.launch();
    } catch (error) {
      session.close();
      throw error;
    }

    this.sessions.set(id, session);
    return session;
  }

  /**
   * 投放一首歌。
   *
   * 和 DLNA 一样，这里给设备的是**直连 CDN 地址**，设备自己去取，
   * 服务器不参与音频传输。地址解析复用 DLNA 那套 `resolvePlayable`，
   * 所以嗅探容器、直连优先、代理兜底的逻辑只有一份。
   */
  async cast(id: string, track: CastableTrack, quality = 'high'): Promise<{ route: 'direct' | 'proxy' }> {
    const resolved = await resolvePlayable(track, quality);
    if ('error' in resolved) throw new Error(resolved.error);

    const { url, route, mime } = resolved.source;
    const session = await this.sessionFor(id);
    await session.load({
      url,
      mime,
      title: track.title,
      artists: track.artist,
      album: track.album,
      cover: track.cover,
    });
    this.activeId = id;
    this.activeTrack = track;
    return { route };
  }

  /** 当前状态；没在投放就返回 null。 */
  async status(id: string): Promise<CastStatus | null> {
    const session = this.sessions.get(id);
    if (!session || session.isClosed) return null;
    // 先用推送缓存，没有才主动问一次。
    return session.getStatus() ?? (await session.refresh());
  }

  play(id: string): void {
    this.sessions.get(id)?.play();
  }

  pause(id: string): void {
    this.sessions.get(id)?.pause();
  }

  seek(id: string, seconds: number): void {
    this.sessions.get(id)?.seek(seconds);
  }

  setVolume(id: string, level: number): void {
    this.sessions.get(id)?.setVolume(level);
  }

  setMuted(id: string, muted: boolean): void {
    this.sessions.get(id)?.setMuted(muted);
  }

  /** 退出投放并断开连接。 */
  async release(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session) {
      await session.release();
      this.sessions.delete(id);
    }
    if (this.activeId === id) {
      this.activeId = null;
      this.activeTrack = null;
    }
  }

  /** 正在投放的设备 id。 */
  get castingId(): string | null {
    return this.activeId;
  }

  /** 正在投放的曲目。 */
  get castingTrack(): CastableTrack | null {
    return this.activeTrack;
  }
}
