import { BrowserWindow } from 'electron';
import { CastManager, type CastRendererInfo } from './manager.js';
import { localIPv4Addresses } from '../localNet';
import { createIpcGate } from '../ipcGate';
import type { CastableTrack } from '../playable.js';
import type { CastStatus } from './session.js';

/**
 * Cast 的 IPC 层。
 *
 * 结构与 `dlna/ipc.ts` 保持一致：一个协议一位开关、统一的闸门包装、
 * 关掉时立刻停止监听。
 *
 * 两个协议各自维护自己的监听器和设备缓存，任何一个关掉都不影响另一个。
 */

const manager = new CastManager();

let enabled = false;

/** 更新开关；由主进程在配置变化时调用。 */
export function setCastEnabled(next: boolean): void {
  if (enabled === next) return;
  enabled = next;

  if (next) {
    manager.startWatching();
  } else {
    // 关掉时断开所有会话并清空缓存：留着连接会让设备上的接收器一直亮着。
    manager.stopWatching();
    manager.clear();
  }
}

function assertEnabled(): void {
  if (!enabled) throw new Error('Google Cast 已在设置里关闭');
}

/** 包一层开关检查；实现在 `../ipcGate.ts`，与 DLNA 共用。 */
const handle = createIpcGate(assertEnabled);

export function registerCastIpc(initialEnabled: boolean): void {
  enabled = initialEnabled;
  if (enabled) manager.startWatching();

  /*
   * 设备断开 → 推给所有窗口。
   *
   * 触发点：设备意外退出（断电、切 App、Wi-Fi 断），
   * TLS socket 收到 ECONNRESET/EPIPE 或对端 FIN。
   *
   * 这些错误已经在 `CastConnection` 里被接住，不会变成未捕获异常
   * 弹原生错误框，但用户仍然需要知道「为什么停了」。
   */
  manager.onSessionEnded = (id: string, reason: string): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('cast:session-ended', id, reason);
    }
  };

  handle('cast:discover', async (timeoutMs?: unknown): Promise<CastRendererInfo[]> => {
    /*
     * 钳到 [500, 10_000]，和 `dlna/ipc.ts` 保持一致。
     *
     * 不钳的话，渲染进程传个 `999999` 会把 5353 的 watcher 挂住 16 分钟，
     * 端口扫描也同时挂住——这段时间内所有后续 discover 都在抢同一个
     * UDP 端口（Windows 上多个 socket 绑同一端口时组播分发不保证每个
     * socket 都收到），整个 Cast 面板不可用。
     */
    const timeout =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
        ? Math.min(10_000, Math.max(500, timeoutMs))
        : 2500;
    return manager.discover(timeout);
  });

  handle('cast:known', (): CastRendererInfo[] => manager.known());

  /**
   * 监听失败的原因（mDNS 端口被占用等）。
   *
   * 单独一个通道而不是塞进 discover 的返回值：`discover` 的契约是
   * 「扫到哪些设备」，混进错误信息会让调用方到处判空。界面在扫完
   * 一轮后顺手取一次这个值即可。
   */
  handle('cast:listen-error', (): string => manager.error);

  // 与 DLNA 同名的通道：只开 Cast 时界面也要能显示本机在哪个网段。
  handle(
    'cast:local-addresses',
    (): Array<{ address: string; iface: string }> =>
      localIPv4Addresses().map(({ address, iface }) => ({ address, iface })),
  );

  handle('cast:add-by-address', (address: unknown): CastRendererInfo => {
    if (typeof address !== 'string' || !address.trim()) throw new Error('地址不能为空');
    return manager.addByAddress(address);
  });

  handle(
    'cast:cast',
    async (
      id: unknown,
      track: unknown,
      quality?: unknown,
    ): Promise<{ route: 'direct' | 'proxy' }> => {
      if (typeof id !== 'string') throw new Error('设备 id 不合法');
      const input = track as CastableTrack;
      if (!input || typeof input.platform !== 'string' || typeof input.id !== 'string') {
        throw new Error('曲目信息不完整');
      }
      const level = typeof quality === 'string' ? quality : 'high';
      return manager.cast(id, input, level);
    },
  );

  handle('cast:status', async (id: unknown): Promise<CastStatus | null> => {
    if (typeof id !== 'string') return null;
    return manager.status(id);
  });

  handle('cast:play', (id: unknown): void => {
    if (typeof id === 'string') manager.play(id);
  });

  handle('cast:pause', (id: unknown): void => {
    if (typeof id === 'string') manager.pause(id);
  });

  handle('cast:seek', (id: unknown, seconds: unknown): void => {
    if (typeof id === 'string' && typeof seconds === 'number') manager.seek(id, seconds);
  });

  handle('cast:set-volume', (id: unknown, level: unknown): void => {
    if (typeof id === 'string' && typeof level === 'number') manager.setVolume(id, level);
  });

  handle('cast:set-muted', (id: unknown, muted: unknown): void => {
    if (typeof id === 'string' && typeof muted === 'boolean') manager.setMuted(id, muted);
  });

  handle('cast:release', async (id: unknown): Promise<void> => {
    if (typeof id === 'string') await manager.release(id);
  });
}

/** 应用退出时调用：断开所有会话。 */
export function disposeCast(): void {
  manager.stopWatching();
  manager.clear();
}
