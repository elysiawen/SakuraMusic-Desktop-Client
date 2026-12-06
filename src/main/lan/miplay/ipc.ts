/**
 * 小米妙播 IPC 层。
 *
 * 前缀 `miplay:`，通道与 cast/dlna 保持一致风格。
 * 开关由主进程配置 `miplayEnabled` 驱动——关掉时所有通道返回空值/直接拒绝。
 */

import { BrowserWindow, ipcMain } from 'electron';
import { MiPlayManager, type MiPlayRendererInfo, type MiPlayRuntimeStatus } from './manager.js';
import { createIpcGate } from '../ipcGate';
import { getConfig } from '../../config/store.js';

const manager = new MiPlayManager();

// 闸门：关了就不让进。配置变更时动态切换 enabled 值。
let enabled = true;
const handle = createIpcGate(() => enabled);


export function setMiPlayEnabled(next: boolean): void {
  enabled = next;
  if (!next) {
    // 关掉时把所有活跃会话停掉（类似 Cast/Dlna 关开关的行为）
    manager.clear();
  }
}

export function registerMiPlayIpc(initialEnabled = true): void {
  enabled = initialEnabled;

  /*
   * 投送时显示的名字用 `设置 → 设备名` 里那个。
   *
   * 每次建会话现取 `getConfig()`，不是启动时缓存一份：
   * 用户改完名字立刻生效，不用重启。
   *
   * 取不到就让 manager 退回 `DEFAULT_IDENTITY`，投送不会因为
   * 一个名字失败。
   */
  manager.deviceName = (): string => {
    try {
      return getConfig().deviceName ?? '';
    } catch {
      return '';
    }
  };

  /*
   * 设备侧改音量 → 主动推给所有窗口。
   *
   * 这是「设备上调了音量，客户端不实时」的根治点。
   *
   * 链路：设备发 `0x0022 NOTIFY`（`06 'volume' 07 u32be`）
   *   → ControlSession 常驻读取泵解出
   *   → handleNotify → onVolumeChanged
   *   → session → manager.onDeviceVolumeChanged
   *   → 这里 → webContents.send('miplay:volume-changed')
   *   → 渲染进程立刻更新，不等 1.5 秒轮询
   *
   * 用广播而不是只发给某一个窗口：歌词窗/任务栏预览窗也可能要显示音量。
   */
  manager.onDeviceVolumeChanged = (id: string, volume: number): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('miplay:volume-changed', id, volume);
    }
  };

  /*
   * 会话异常结束 → 推给所有窗口。
   *
   * 触发点：设备意外退出（断电、切 App、Wi-Fi 断），socket 收到
   * ECONNRESET/EPIPE。这些错误已经在 session 里被 `guardSocket` 接住，
   * 不会变成未捕获异常，但用户仍然需要知道「为什么停了」。
   *
   * 渲染侧收到后弹 toast + 把该设备从投放列表摘掉。
   */
  manager.onSessionEnded = (id: string, reason: string): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('miplay:session-ended', id, reason);
    }
  };

  handle('miplay:discover', async (timeoutMs?: unknown): Promise<MiPlayRendererInfo[]> => {
    const timeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : 5000;
    return manager.discover(timeout);
  });

  handle('miplay:known', (): MiPlayRendererInfo[] => manager.known());

  handle('miplay:listen-error', (): string => manager.error);

  handle('miplay:local-addresses', (): Array<{ address: string; iface: string }> => manager.localAddresses());

  handle('miplay:add-by-address', (address: unknown): MiPlayRendererInfo => {
    if (typeof address !== 'string' || !address.trim()) throw new Error('地址不能为空');
    return manager.addByAddress(address.trim());
  });

  handle('miplay:cast', async (id: unknown, audioSrc?: unknown): Promise<MiPlayRuntimeStatus> => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('设备 id 不能为空');
    const src = typeof audioSrc === 'string' && audioSrc.trim() ? audioSrc.trim() : undefined;

    // audioSrc 只作记录用：解码和编码都在渲染进程（WebCodecs）做，
    // 主进程只负责把 AU 打包成 TS/RTP 推出去。
    return await manager.cast(id.trim(), src);
  });

  handle('miplay:status', (id: unknown): MiPlayRuntimeStatus | null => {
    if (typeof id !== 'string') return null;
    return manager.status(id);
  });

  handle('miplay:active-ids', (): string[] => manager.activeIds());

  handle('miplay:push-frame', (id: unknown, au: unknown, ptsUs: unknown): void => {
    if (typeof id !== 'string') return;
    if (!(au instanceof Buffer || au instanceof Uint8Array)) return;
    const pts = typeof ptsUs === 'number' && Number.isFinite(ptsUs) ? ptsUs : 0;
    manager.pushFrame(id, au instanceof Buffer ? au : Buffer.from(au), pts);
  });

  handle('miplay:queue-depth', (id: unknown): number => {
    if (typeof id !== 'string') return 0;
    return manager.queueDepth(id);
  });

  handle('miplay:play', (id: unknown): void => {
    if (typeof id === 'string') manager.resume(id);
  });
  handle('miplay:pause', (id: unknown): void => {
    if (typeof id === 'string') manager.pause(id);
  });
  /*
   * `seek-to-start` 支持可选的**统一锚点**。
   *
   * 多设备同步的核心：每台设备各自在 `seekToStart` 里取 `nowUs()`，
   * 而 `nowUs()` 是 `performance.now()`——进程内单调时钟，各次调用
   * 之间会差出 IPC 调度、事件循环、socket 写入的时间。并发调十台，
   * 慢的那台可能晚 200ms 才锚定，播放位置就差 200ms。
   *
   * 传同一个 `anchorUs` 进来，所有设备就用同一个时间基准，
   * 播放位置的差只剩电视自己的渲染抖动。
   *
   * `anchorUs` 必须是**主进程**的 `performance.now() * 1000` 基准：
   * 渲染进程的 `performance.now()` 是另一个进程的单调时钟，
   * 数值不可比。所以锚点由主进程的 `miplay:sync-anchor` 生成，
   * 渲染侧拿到之后原样透传。
   */
  handle('miplay:seek-to-start', (id: unknown, startMs: unknown, anchorUs?: unknown): void => {
    if (typeof id !== 'string') return;
    const ms = typeof startMs === 'number' && Number.isFinite(startMs) && startMs > 0
      ? startMs
      : 0;
    const anchor = typeof anchorUs === 'number' && Number.isFinite(anchorUs) && anchorUs > 0
      ? anchorUs
      : undefined;
    manager.seekToStart(id, ms, anchor);
  });
  /*
   * 生成一个统一锚点，供多设备在**同一时刻**起播。
   *
   * `leadMs` 是提前量：锚点不能是「现在」，得给各设备留出收到指令、
   * 开始推流的时间。太小的话慢的设备收到时锚点已过期，电视会把
   * latency 钳到 0 从当前点开始播，反而更乱。
   *
   * 默认 500ms：覆盖最慢的 IPC 往返 + socket 写入，实测留有余量。
   */
  handle('miplay:sync-anchor', (leadMs?: unknown): number => {
    const lead = typeof leadMs === 'number' && Number.isFinite(leadMs)
      ? Math.min(3_000, Math.max(0, leadMs))
      : 500;
    return Math.floor(performance.now() * 1000) + Math.round(lead * 1000);
  });
  handle('miplay:set-volume', (id: unknown, level: unknown): void => {
    /*
     * `Number.isFinite` 不能省：`typeof NaN === 'number'` 为真，放行之后
     * `encodeVolume` 里 `buf.writeUInt32BE(NaN)` 会抛
     * `RangeError: The value of "value" is out of range`，异常冒到 IPC
     * 调用方，音量静默不生效。
     */
    if (typeof id === 'string' && typeof level === 'number' && Number.isFinite(level)) {
      manager.setVolume(id, level);
    }
  });
  handle('miplay:set-muted', (id: unknown, muted: unknown): void => {
    if (typeof id === 'string' && typeof muted === 'boolean') manager.setMuted(id, muted);
  });
  /**
   * 上报曲目元数据。
   *
   * 兼容两种调用：旧的 `(id, title, artist)` 和新的 `(id, MiPlayMediaInfo)`。
   * 新形式带封面/专辑/时长/歌词——没有这些电视上的播放卡片基本是空白的。
   */
  handle('miplay:set-media-info', (id: unknown, titleOrInfo: unknown, artist: unknown): void => {
    if (typeof id !== 'string') return;

    if (typeof titleOrInfo === 'string') {
      manager.setMediaInfo(id, titleOrInfo, typeof artist === 'string' ? artist : '');
      return;
    }
    if (titleOrInfo && typeof titleOrInfo === 'object') {
      const o = titleOrInfo as Record<string, unknown>;
      if (typeof o.title !== 'string') return;
      manager.setMediaInfo(id, {
        title: o.title,
        artist: typeof o.artist === 'string' ? o.artist : '',
        album: typeof o.album === 'string' ? o.album : undefined,
        durationMs: typeof o.durationMs === 'number' ? o.durationMs : undefined,
        coverBase64: typeof o.coverBase64 === 'string' ? o.coverBase64 : undefined,
        lyricsBase64: typeof o.lyricsBase64 === 'string' ? o.lyricsBase64 : undefined,
      });
    }
  });

  /**
   * 渲染侧编码结束（这首没有更多 AU 了）。
   *
   * 没有这个信号，主进程分不清「送完」和「还在编码」，
   * 就没法判断播完，自动切下一首永远不会触发。
   *
   * **必须用 `ipcMain.on`，不能用 `handle`。**
   *
   * 渲染侧是 `ipcRenderer.send`（单向通知，不关心返回值），
   * 而 `handle` 内部是 `ipcMain.handle`，只响应 `invoke`。
   * 两者通道名一样但对不上，`send` 过来的消息主进程永远收不到——
   * 自动切歌就永远不触发。
   */
  /*
   * 先摘掉旧的，避免 registerMiPlayIpc 被重复调用时累积监听器。
   * `ipcMain.on` 不像 `ipcMain.handle` 那样会覆盖同名通道，
   * 重复注册会让同一帧被处理多次。
   */
  ipcMain.removeAllListeners('miplay:source-ended');
  ipcMain.on('miplay:source-ended', (_event, id: unknown) => {
    if (!enabled) return;
    if (typeof id === 'string') manager.markSourceEnded(id);
  });

  handle('miplay:release', async (id: unknown): Promise<void> => {
    if (typeof id === 'string') await manager.release(id);
  });
}

export function disposeMiPlay(): void {
  manager.clear();
}
