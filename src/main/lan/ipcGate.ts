import { ipcMain } from 'electron';

/**
 * 局域网协议的 IPC 闸门。
 *
 * 两个协议的 `ipc.ts` 原本各写了一份完全相同的 `handle()` 包装，只有
 * 检查函数不同。抽到这里之后，新增协议只要传自己的 `assertEnabled` 就够了。
 *
 * 为什么要有闸门：逐个 handler 里手写开关检查容易漏（新增通道时最危险），
 * 统一包一层，关掉时任何通道都进不来——「关」在网络层面是可验证的。
 *
 * `guard` 在关闭时抛异常，异常消息就是用户看到的错误文案。用「抛异常」
 * 而不是「返回 boolean + 文案」：开关检查的语义本来就是「不满足就拒绝」，
 * 让各协议自己决定怎么说，比在这里拼字符串更准。
 */
export function createIpcGate(guard: () => void): <T extends unknown[], R>(
  channel: string,
  handler: (...args: T) => R | Promise<R>,
) => void {
  return function handle<T extends unknown[], R>(
    channel: string,
    handler: (...args: T) => R | Promise<R>,
  ): void {
    ipcMain.handle(channel, async (_event, ...args) => {
      guard();
      return handler(...(args as T));
    });
  };
}
