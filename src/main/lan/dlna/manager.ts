import { describeRenderer, Renderer, type RendererDescription } from './renderer';
import { searchRenderers, watchAnnouncements, type NotifyWatcher, type SsdpHit } from './discovery';

/**
 * 渲染器管理：发现、描述缓存、在线状态。
 *
 * 两件事需要平衡：
 *
 * - **发现要快**：用户打开面板就想看到设备，所以搜索窗口只有 3 秒；
 * - **描述要缓存**：每次投送都重新拉 description.xml 太浪费（设备描述很少变），
 *   但**必须能被失效**——设备重启后 controlURL 可能变（实测那台电视端口是 49152，
 *   换了端口就全错了）。
 *
 * 所以：描述缓存带 TTL，且控制调用失败时自动失效重取一次。
 */

const DESCRIPTION_TTL_MS = 10 * 60 * 1000;

interface CachedRenderer {
  renderer: Renderer;
  description: RendererDescription;
  hit: SsdpHit;
  fetchedAt: number;
  lastSeenAt: number;
}

export interface RendererSummary {
  /** 稳定身份，来自设备的 UDN/USN。 */
  id: string;
  name: string;
  model: string;
  manufacturer: string;
  /** 设备当前 IP（可能变）。 */
  address: string;
  /** 设备描述地址。 */
  location: string;
}

export class RendererManager {
  private readonly cache = new Map<string, CachedRenderer>();
  private watcher: NotifyWatcher | null = null;
  private discovering: Promise<RendererSummary[]> | null = null;
  /**
   * 最近一次扫描的 socket 层失败原因；正常时为空串。
   *
   * 与 Cast 的 `manager.error` 同义：用来区分「局域网里没有设备」和
   * 「组播根本没跑起来」。后者是协议层失败，必须让用户看到真实原因。
   */
  private lastError = '';

  get error(): string {
    return this.lastError;
  }

  /** 打开通告监听。重复调用无害。 */
  startWatching(): void {
    if (this.watcher) return;
    this.watcher = watchAnnouncements(
      (hit) => {
        // 收到 alive 只更新「最近见到」的时间，不主动拉描述——
        // 描述在真正需要控制时再取，省掉一批无谓请求。
        const existing = this.cache.get(hit.usn);
        if (existing) {
          existing.lastSeenAt = Date.now();
          existing.hit = hit;
        }
      },
      (usn) => {
        // 一个条目挂在多个键下（USN / UDN / location），按条目引用整批删掉，
        // 否则别名的键会残留成「幽灵设备」。
        const entry = this.cache.get(usn);
        if (!entry) return;
        for (const [key, value] of [...this.cache]) {
          if (value === entry) this.cache.delete(key);
        }
      },
    );
  }

  stopWatching(): void {
    this.watcher?.stop();
    this.watcher = null;
  }

  /**
   * 扫描局域网里的渲染器。
   *
   * 并发调用会复用同一次扫描：面板可能被快速开关，不该每次都发一轮组播。
   */
  async discover(timeoutMs = 3000): Promise<RendererSummary[]> {
    if (this.discovering) return this.discovering;

    this.lastError = '';
    this.discovering = (async () => {
      const hits = await searchRenderers(timeoutMs, (message) => {
        this.lastError = message;
      });
      const summaries = await Promise.all(hits.map((hit) => this.ingest(hit)));
      return summaries.filter((item): item is RendererSummary => item !== null);
    })();

    try {
      return await this.discovering;
    } finally {
      this.discovering = null;
    }
  }

  /** 把一条 SSDP 应答变成可用的渲染器条目；拉不到描述就跳过。 */
  private async ingest(hit: SsdpHit): Promise<RendererSummary | null> {
    try {
      const renderer = await this.resolveRenderer(hit);
      return {
        id: renderer.id,
        name: renderer.name,
        model: renderer.description.modelName,
        manufacturer: renderer.description.manufacturer,
        address: hit.address,
        location: hit.location,
      };
    } catch {
      // 有 AVTransport 才算播放目标；拉不到描述的设备直接忽略。
      return null;
    }
  }

  /**
   * 把渲染器写进缓存，并让它同时能用 **USN** 和 **UDN** 取到。
   *
   * 这两个值不一样：SSDP 应答里的 USN 带服务后缀
   * （`uuid:xxx::urn:schemas-upnp-org:device:MediaRenderer:1`），
   * 而设备描述里的 UDN 只有 `uuid:xxx`。
   *
   * 对外暴露的 `id` 用 UDN（不带后缀，更干净），但 SSDP 通告、byebye
   * 和重复扫描都按 USN 来，所以两个键都得能命中——否则
   * `discover()` 返回的 id 交给 `get()` 会查不到，用户看到的就是
   * 「设备不在列表里，请先扫描局域网」。
   */
  private store(keys: string[], entry: CachedRenderer): void {
    for (const key of keys) {
      if (key) this.cache.set(key, entry);
    }
  }

  /** 取（或建立）一台渲染器的控制句柄。描述带 TTL 缓存。 */
  async resolveRenderer(hit: SsdpHit): Promise<Renderer> {
    const key = hit.usn;
    const cached = this.cache.get(key);
    const fresh = cached && Date.now() - cached.fetchedAt < DESCRIPTION_TTL_MS;

    if (cached && fresh) {
      cached.lastSeenAt = Date.now();
      // 地址可能变了（DHCP 续租 / 设备重启），跟着更新。
      cached.hit = hit;
      return cached.renderer;
    }

    const description = await describeRenderer(hit.location);
    const renderer = new Renderer(description.udn || key, hit.address, description, hit.location);
    const entry: CachedRenderer = {
      renderer,
      description,
      hit,
      fetchedAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    this.store([key, renderer.id, description.udn], entry);
    return renderer;
  }

  /** 按 id 取已知渲染器；不存在时抛错（调用方应先 discover）。 */
  get(id: string): Renderer | null {
    const entry = this.cache.get(id);
    return entry?.renderer ?? null;
  }

  /**
   * 拿最近一次发现的结果（不重新扫描）。
   *
   * 一个条目在缓存里挂多个键（USN / UDN），所以按 `renderer.id` 去重，
   * 否则同一台设备会出现好几次。
   */
  known(): RendererSummary[] {
    const seen = new Set<string>();
    const list: RendererSummary[] = [];
    for (const [key, entry] of this.cache) {
      const id = entry.renderer.id || key;
      if (seen.has(id)) continue;
      seen.add(id);
      list.push({
        id,
        name: entry.renderer.name,
        model: entry.description.modelName,
        manufacturer: entry.description.manufacturer,
        address: entry.hit.address,
        location: entry.hit.location,
      });
    }
    return list;
  }

  /**
   * 手动按 IP/描述地址接入。
   *
   * 给「SSDP 发现不到但知道地址」的场景兜底：跨网段、组播被交换机过滤、
   * 或者设备只在被直接问时才应答。
   */
  async addByLocation(location: string, address?: string): Promise<Renderer> {
    const normalized = location.startsWith('http') ? location : `http://${location}`;
    let host = address ?? '';
    if (!host) {
      try {
        host = new URL(normalized).hostname;
      } catch {
        throw new Error('设备地址格式不对');
      }
    }
    const description = await describeRenderer(normalized);
    const key = description.udn || `location:${normalized}`;
    const renderer = new Renderer(description.udn || key, host, description, normalized);
    this.store([key, renderer.id, `location:${normalized}`], {
      renderer,
      description,
      hit: { location: normalized, address: host, usn: key, server: '' },
      fetchedAt: Date.now(),
      lastSeenAt: Date.now(),
    });
    return renderer;
  }

  /** 让某台设备的描述缓存失效（控制调用失败后重试用）。 */
  invalidate(id: string): void {
    const entry = this.cache.get(id);
    if (!entry) return;
    entry.fetchedAt = 0;
  }

  /**
   * 清空所有已知设备。
   *
   * 关掉总开关时调用：留着缓存的话，下次打开会看到一批早已离线、
   * controlURL 可能已经失效的条目，点投送只会报错。
   */
  clear(): void {
    this.cache.clear();
  }

  /**
   * 带一次自动重取的控制调用。
   *
   * 设备重启后 controlURL 可能变（端口换了），此时旧的缓存地址会 500。
   * 失效重取一次就能恢复，不需要用户手动刷新。
   */
  async withRetry<T>(id: string, operation: (renderer: Renderer) => Promise<T>): Promise<T> {
    const entry = this.cache.get(id);
    if (!entry) throw new Error('设备不在列表里，请先扫描');
    try {
      return await operation(entry.renderer);
    } catch (error) {
      this.invalidate(id);
      const fresh = await this.resolveRenderer(entry.hit);
      return operation(fresh);
    }
  }
}
