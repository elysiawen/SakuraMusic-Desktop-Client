import type {
  DlnaCastResult,
  DlnaNowPlaying,
  DlnaRenderer,
  DlnaTrackInput,
  DlnaVolume,
} from '@shared/ipc';
import { BrowserWindow } from 'electron';
import { castTrack, readNowPlaying } from '../playable.js';
import { localIPv4Addresses } from '../localNet';
import { createIpcGate } from '../ipcGate';
import { RendererManager, type RendererSummary } from './manager';
import { Renderer } from './renderer';

/**
 * DLNA 的 IPC 通道。
 *
 * 主进程持有 RendererManager 单例：发现结果与设备描述缓存要跨调用复用，
 * 否则每次读数都会重新拉一遍 description.xml。
 *
 * 所有通道都是 `dlna:` 前缀。渲染进程只拿到「设备列表 + 投送结果 + 播放状态」，
 * 不接触任何凭据——`play/resolve` 在主进程侧用会话 Cookie 发。
 */

const manager = new RendererManager();

/**
 * 开关的运行时状态。
 *
 * 每个协议一位。没有独立的总闸——全关就是彻底停用，
 * 任一开启就只启那一套。
 *
 * 关掉时不只是隐藏界面：SSDP 的组播 socket 会被真正关掉，
 * 所有 IPC 通道一律拒绝。这样「关」在网络层面是可验证的——
 * 设备侧再也收不到这台机器的 M-SEARCH，本机也不再监听 1900。
 */
let enabled = false;

/** 更新开关；由主进程在配置变化时调用。 */
export function setDlnaEnabled(next: boolean): void {
  if (enabled === next) return;
  enabled = next;

  if (next) {
    manager.startWatching();
  } else {
    // 关掉监听并清空设备缓存，避免下次打开时看到一批过期条目。
    manager.stopWatching();
    manager.clear();
  }
}

function assertEnabled(): void {
  if (!enabled) throw new Error('DLNA 已在设置里关闭');
}

/**
 * 包一层开关检查。
 *
 * 实现在 `../ipcGate.ts`：Cast 侧原本也有一份相同的包装，
 * 合并到一处避免新增通道时漏掉闸门。
 */
const handle = createIpcGate(assertEnabled);

function toRenderer(summary: RendererSummary): DlnaRenderer {
  return {
    id: summary.id,
    name: summary.name,
    model: summary.model,
    manufacturer: summary.manufacturer,
    address: summary.address,
    location: summary.location,
  };
}

/** 取渲染器；不在列表里时抛一个能看懂的错误。 */
function requireRenderer(id: string): Renderer {
  const renderer = manager.get(id);
  if (!renderer) throw new Error('设备不在列表里，请先扫描局域网');
  return renderer;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function registerDlnaIpc(initialEnabled: boolean): void {
  enabled = initialEnabled;
  // 只有开关打开时才监听通告；关着的时候不产生任何网络流量。
  if (enabled) manager.startWatching();

  /**
   * 扫到一台设备 → 立刻推给所有窗口。
   *
   * 这是「搜到哪个先显示哪个」：SSDP 应答几十毫秒就到，但每台还要拉
   * `description.xml` 才知道名字。之前 `Promise.all` 等全部拉完才返回，
   * 慢设备（电视休眠唤醒）把整批拖到几秒后。
   *
   * 用广播而不是只发给某一个窗口：设备页、设置页都可能开着。
   */
  manager.onRendererFound = (summary: RendererSummary): void => {
    const renderer = toRenderer(summary);
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('dlna:renderer-found', renderer);
    }
  };

  handle('dlna:discover', async (timeoutMs?: unknown): Promise<DlnaRenderer[]> => {
    const timeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
      ? Math.min(10_000, Math.max(500, timeoutMs))
      : 3000;
    try {
      const found = await manager.discover(timeout);
      return found.map(toRenderer);
    } catch {
      // 组播发不出去（无网卡 / 权限）时返回空列表，而不是让界面报错。
      return [];
    }
  });

  handle('dlna:known', (): DlnaRenderer[] => manager.known().map(toRenderer));

  /**
   * 监听失败的原因（1900 端口被占用、防火墙拦 UDP 等）。
   *
   * 与 `cast:listen-error` 对齐：`discover` 的契约是「扫到哪些设备」，
   * 混进错误信息会让调用方到处判空。界面在扫完一轮后顺手取一次即可。
   */
  handle('dlna:listen-error', (): string => manager.error);

  handle('dlna:add-by-location', async (location: unknown): Promise<DlnaRenderer> => {
    const text = String(location ?? '').trim();
    if (!text) throw new Error('请填写设备地址');
    const renderer = await manager.addByLocation(text);
    return {
      id: renderer.id,
      name: renderer.name,
      model: renderer.description.modelName,
      manufacturer: renderer.description.manufacturer,
      address: renderer.address,
      location: renderer.location,
    };
  });

  handle('dlna:local-addresses', (): Array<{ address: string; iface: string }> =>
    localIPv4Addresses().map(({ address, iface }) => ({ address, iface })),
  );

  handle(
    'dlna:cast',
    async (rendererId: unknown, track: unknown, quality?: unknown): Promise<DlnaCastResult> => {
      const id = String(rendererId ?? '');
      const payload = track as DlnaTrackInput | null;
      if (!payload || !payload.key || !payload.platform || !payload.id) {
        return { ok: false, route: 'direct', mime: '', mimeSupported: false, error: '曲目信息不完整' };
      }
      const level = typeof quality === 'string' && quality ? quality : 'high';
      try {
        const renderer = requireRenderer(id);
        return await castTrack(renderer, payload, level);
      } catch (error) {
        return { ok: false, route: 'direct', mime: '', mimeSupported: false, error: errorMessage(error) };
      }
    },
  );

  handle('dlna:now-playing', async (rendererId: unknown): Promise<DlnaNowPlaying> => {
    const id = String(rendererId ?? '');
    return manager.withRetry(id, (renderer) => readNowPlaying(renderer));
  });

  /**
   * 读音量。
   *
   * **这是只读查询，设备不在列表里不算错误。**
   *
   * 之前这里直接 `withRetry`，缓存里没有就抛「设备不在列表里，请先扫描」。
   * 渲染侧的轮询虽然 `catch` 掉了，但 `ipcMain.handle` 抛出的异常
   * Electron 会自己打一条 `Error occurred in handler for 'dlna:get-volume'`，
   * 轮询每秒一次，日志就被刷满了。
   *
   * 实际场景：设备同时支持 MiPlay 和 DLNA，用户用 MiPlay 投送时 DLNA 的
   * 设备列表里还留着它（那是之前扫到的），于是每秒问一次、每秒抛一次。
   *
   * 读不到就返回 `{ volume: null, mute: null }`——这正是 `DlnaVolume`
   * 里「没读到」的语义，界面本来就会正确处理。
   */
  handle('dlna:get-volume', async (rendererId: unknown): Promise<DlnaVolume> => {
    const id = String(rendererId ?? '');
    if (!manager.get(id)) return { volume: null, mute: null };
    try {
      // 只读：不调用任何 SetVolume / SetMute。
      return await manager.withRetry(id, (renderer) => renderer.getVolume());
    } catch {
      /*
       * 设备在线但不接受 GetVolume（部分电视就是这样），或者重试后仍失败。
       * 同样按「没读到」处理，不要把异常抛回渲染侧。
       */
      return { volume: null, mute: null };
    }
  });

  handle('dlna:set-volume', async (rendererId: unknown, volume: unknown): Promise<DlnaVolume> => {
    const id = String(rendererId ?? '');
    /*
     * **必须要求 `typeof === 'number'`，不能用 `Number()`。**
     *
     * `Number(null)` / `Number('')` / `Number([])` / `Number(false)`
     * 全是 `0`，而 `Number.isFinite(0)` 为真——非法入参会被静默当成
     * 「音量设为 0」，用户突然听不到声音，还没有任何报错。
     */
    if (typeof volume !== 'number' || !Number.isFinite(volume)) {
      throw new Error('音量必须是数字');
    }
    const value = volume;
    return manager.withRetry(id, async (renderer) => {
      await renderer.setVolume(value);
      /*
       * 回读一次：设备可能把音量夹到自己的上限（有的只到 80），界面要以设备为准。
       *
       * 回读值**不作为「是否生效」的判据**：部分电视（如这台小米电视）
       * 的 SetVolume 已经生效，但 GetVolume 长期返回设置前的旧值。
       * 拿它判失败只会误报「设备没响应」，显示层会自行过滤陈旧回读。
       */
      return renderer.getVolume();
    });
  });

  handle('dlna:set-mute', async (rendererId: unknown, mute: unknown): Promise<DlnaVolume> => {
    const id = String(rendererId ?? '');
    return manager.withRetry(id, async (renderer) => {
      await renderer.setMute(Boolean(mute));
      return renderer.getVolume();
    });
  });

  handle('dlna:play', async (rendererId: unknown): Promise<void> => {
    const id = String(rendererId ?? '');
    await manager.withRetry(id, (renderer) => renderer.play());
  });

  handle('dlna:pause', async (rendererId: unknown): Promise<void> => {
    const id = String(rendererId ?? '');
    await manager.withRetry(id, (renderer) => renderer.pause());
  });

  handle('dlna:stop', async (rendererId: unknown): Promise<void> => {
    const id = String(rendererId ?? '');
    await manager.withRetry(id, (renderer) => renderer.stop());
  });

  handle('dlna:seek', async (rendererId: unknown, target: unknown): Promise<void> => {
    const id = String(rendererId ?? '');
    const text = String(target ?? '').trim();
    if (!/^\d{1,2}:\d{2}:\d{2}$/.test(text)) throw new Error('时间格式应为 H:MM:SS');
    await manager.withRetry(id, (renderer) => renderer.seek(text));
  });
}

/** 应用退出时关掉组播监听。 */
export function disposeDlna(): void {
  manager.stopWatching();
  // 与 cast 的 dispose 保持一致：退出时把缓存也清掉，
  // 避免下次启动的极短窗口里用到上一轮的过期描述。
  manager.clear();
}
