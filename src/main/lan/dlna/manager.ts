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
   * 一台设备就绪时的回调（增量发现）。
   *
   * SSDP 应答本身几十毫秒就到，但每台设备还要拉一次 `description.xml`
   * 才知道名字和 AVTransport 能力。之前是 `Promise.all` 等**全部**拉完
   * 才返回，慢设备（电视休眠唤醒）会把整批拖到几秒后。
   *
   * 现在谁先拉完谁先上报。
   */
  onRendererFound?: (summary: RendererSummary) => void;

  /**
   * 扫描局域网里的渲染器。
   *
   * 并发调用会复用同一次扫描：面板可能被快速开关，不该每次都发一轮组播。
   */
  async discover(timeoutMs = 3000): Promise<RendererSummary[]> {
    if (this.discovering) return this.discovering;

    this.lastError = '';
    this.discovering = (async () => {
      /*
       * 边收应答边拉描述。
       *
       * SSDP 应答几十毫秒就到，但每台还要拉一次 `description.xml`
       * 才知道名字和能力。串成「先收齐所有应答，再并发拉描述」会让
       * 第一批设备白等后面的慢设备。
       *
       * 这里每条应答一到就立刻 `ingest`（内部有描述缓存，重复命中不
       * 重复请求），拉完就上报。
       */
      const pending: Array<Promise<RendererSummary | null>> = [];
      const reported = new Set<string>();

      /*
       * **按 LOCATION 去重，不能按 USN。**
       *
       * 一台设备会对 `MediaRenderer:1` 的搜索回**多条**应答：
       *
       *     USN: uuid:xxx::urn:schemas-upnp-org:device:MediaRenderer:1
       *     USN: uuid:xxx::urn:schemas-upnp-org:service:AVTransport:1
       *     USN: uuid:xxx::urn:schemas-upnp-org:service:RenderingControl:1
       *
       * 三个 USN 各不相同，但 `LOCATION` 都是同一个 `description.xml`。
       * `searchRenderers` 按 USN 去重（它没错——三条确实是不同的记录），
       * 于是同一台设备被 `ingest` 三次，产出三个 `id` 完全相同的
       * summary，界面就显示成两张、三张一样的卡片。
       *
       * 按 LOCATION 去重才对：一个 description.xml 就是一个根设备，
       * 里面嵌的多个 device 由 `describeRenderer` 挑出 MediaRenderer。
       *
       * 顺带消掉一个并发竞态：同一台设备的多条应答几乎同时到达，
       * 两个 `ingest` 都在 `reported` 写入前完成，回调会触发两次。
       * 在这里挡掉，连重复的 `ingest` 都不会发生。
       */
      const byLocation = new Map<string, Promise<RendererSummary | null>>();

      const ingestOnce = (hit: SsdpHit): Promise<RendererSummary | null> => {
        const existing = byLocation.get(hit.location);
        if (existing) return existing;
        const task = this.ingest(hit);
        byLocation.set(hit.location, task);
        return task;
      };

      /** 上报一次（按 id 去重，`ingest` 失败返回 null 时跳过）。 */
      const reportOnce = (task: Promise<RendererSummary | null>): void => {
        pending.push(
          task.then((summary) => {
            if (summary && !reported.has(summary.id)) {
              reported.add(summary.id);
              try {
                this.onRendererFound?.(summary);
              } catch {
                // 回调出错不影响扫描
              }
            }
            return summary;
          }),
        );
      };

      const hits = await searchRenderers(
        timeoutMs,
        (message) => {
          this.lastError = message;
        },
        (hit) => reportOnce(ingestOnce(hit)),
      );

      /*
       * 收尾补齐：`onHit` 只覆盖「扫描过程中到达的应答」，
       * 而 `searchRenderers` 返回的 `hits` 是去重后的全集。
       * 极端情况下（应答在 `finish()` 之后到达）会有遗漏，这里兜一遍。
       *
       * `ingestOnce` 会命中上面的 location 表，重复调用不产生网络请求。
       */
      for (const hit of hits) reportOnce(ingestOnce(hit));

      const summaries = await Promise.all(pending);
      /*
       * 最终列表**再按 id 去重一次**。
       *
       * `byLocation` 挡住了「同 location 多 USN」这条主要路径，但还有
       * 别的可能：设备重启后换了 LOCATION 但 UDN 不变、或者
       * `description.xml` 的 URL 带不同查询串。按 id 兜底最稳。
       */
      const seen = new Set<string>();
      const out: RendererSummary[] = [];
      for (const item of summaries) {
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
      return out;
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

  /**
   * 取（或建立）一台渲染器的控制句柄。描述带 TTL 缓存。
   *
   * ## 缓存键用 LOCATION，不用 USN
   *
   * 一台设备会对 `MediaRenderer:1` 的搜索回多条应答，每条 `USN` 都不同
   * （`::device:MediaRenderer:1`、`::service:AVTransport:1`、
   * `::service:RenderingControl:1`），但 `LOCATION` 都是同一个
   * `description.xml`。
   *
   * 之前以 USN 为键，同一台设备就建了**三个** `CachedRenderer` 条目：
   *
   * - `known()` 按 `renderer.id` 去重，看不出问题；
   * - 但 `discover()` 返回的数组里三个条目各产出一个 summary，
   *   `id` 完全相同 → 界面上同一台设备显示成两三张卡；
   * - `lastSeenAt` 还被分散在三个条目上，`byebye` 只能清掉其中一个。
   *
   * 一个 `description.xml` 就是一个根设备（里面嵌的多个 `<device>`
   * 由 `describeRenderer` 挑出 MediaRenderer），所以 LOCATION 才是
   * 设备的真实身份。
   *
   * `store` 仍会额外写 USN / UDN 键，让 `byebye` 按 USN 也能命中。
   */
  async resolveRenderer(hit: SsdpHit): Promise<Renderer> {
    const key = hit.location;
    const cached = this.cache.get(key);
    const fresh = cached && Date.now() - cached.fetchedAt < DESCRIPTION_TTL_MS;

    if (cached && fresh) {
      cached.lastSeenAt = Date.now();
      // 地址可能变了（DHCP 续租 / 设备重启），跟着更新。
      cached.hit = hit;
      return cached.renderer;
    }

    const description = await describeRenderer(hit.location);
    const renderer = new Renderer(description.udn || hit.usn, hit.address, description, hit.location);
    const entry: CachedRenderer = {
      renderer,
      description,
      hit,
      fetchedAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    this.store([key, hit.usn, renderer.id, description.udn], entry);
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
   *
   * ## 只在「连不上」时重取
   *
   * 之前的实现是 `catch` 到任何错误都重取，包括**合法的 UPnP Fault**：
   *
   *   - `701 Transition not available`：设备还在缓冲，这会儿不能 seek；
   *   - `714 Illegal MIME-type` / `402 Invalid Args`：参数问题；
   *   - `710 Seek mode not supported`。
   *
   * 这些跟 controlURL 变没变毫无关系，重取一遍纯属浪费——而音量轮询
   * 每秒一次，会被放大成持续的 description.xml 请求。
   *
   * 更糟的是重取本身可能失败（设备休眠、网络慢），于是抛出的
   * 「设备描述获取失败」**覆盖掉了原始的 UPnP 错误码**，用户看到的
   * 是完全错误的排查方向。
   *
   * 现在：UPnP Fault（有 `code`）直接抛出；只有网络层错误才重取。
   */
  async withRetry<T>(id: string, operation: (renderer: Renderer) => Promise<T>): Promise<T> {
    const entry = this.cache.get(id);
    if (!entry) throw new Error('设备不在列表里，请先扫描');
    try {
      return await operation(entry.renderer);
    } catch (error) {
      if (!isNetworkError(error)) throw error;

      this.invalidate(id);
      let fresh: Renderer;
      try {
        fresh = await this.resolveRenderer(entry.hit);
      } catch (refreshError) {
        /*
         * 重取失败时**保留原始错误**：那才是「为什么这次操作失败」。
         * 重取的失败只是附带信息。
         */
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(message, { cause: refreshError });
      }
      return operation(fresh);
    }
  }
}

/**
 * 这个错误是不是「设备连不上」（而不是设备明确回了一个业务错误）。
 *
 * SOAP 层的返回形状见 `soap.ts`：UPnP Fault 会把 `errorCode` 放进
 * `faultCode`（401/402/501/701/714…）。那是设备在**正常应答**，
 * 说明 controlURL 是好的，不该重取描述。
 */
function isNetworkError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true;
  const record = error as { faultCode?: unknown; status?: unknown };
  // 有 UPnP 错误码 → 设备答了，是业务错误。
  if (typeof record.faultCode === 'number') return false;
  // 有 HTTP 状态码 → 同上。
  if (typeof record.status === 'number' && record.status > 0) return false;
  // 剩下的是 fetch 失败 / 超时 / DNS 之类。
  return true;
}
