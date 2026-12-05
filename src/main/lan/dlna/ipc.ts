import type {
  DlnaCastResult,
  DlnaNowPlaying,
  DlnaRenderer,
  DlnaTrackInput,
  DlnaVolume,
} from '@shared/ipc';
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

  handle('dlna:get-volume', async (rendererId: unknown): Promise<DlnaVolume> => {
    const id = String(rendererId ?? '');
    // 只读：不调用任何 SetVolume / SetMute。
    return manager.withRetry(id, (renderer) => renderer.getVolume());
  });

  handle('dlna:set-volume', async (rendererId: unknown, volume: unknown): Promise<DlnaVolume> => {
    const id = String(rendererId ?? '');
    const value = Number(volume);
    if (!Number.isFinite(value)) throw new Error('音量必须是数字');
    return manager.withRetry(id, async (renderer) => {
      /*
       * 用 setVolumeAndConfirm 而不是「设完立刻回读」：
       * 设备侧生效有延迟，立刻回读会拿到旧值，进而被误判成
       * 「这台设备不支持音量调节」，把滑杆永久锁死。
       */
      const { volume: state, effective } = await renderer.setVolumeAndConfirm(value);
      return {
        volume: state.volume,
        mute: state.mute,
        // 设备没接受这次调整。上层只提示一次，不锁滑杆。
        ignored: !effective,
      };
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
