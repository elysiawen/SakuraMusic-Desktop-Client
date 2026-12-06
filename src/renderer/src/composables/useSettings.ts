import { ref } from 'vue';
import type { DesktopConfig, DesktopConfigPatch } from '@shared/ipc';
import { useToast } from '@/composables/useToast';
import { useWallpaperStore } from '@/stores/wallpaper';

/**
 * 设置的读写入口。
 *
 * 拆成子组件之后，「谁来保存」需要一个统一答案：如果每段自己调
 * `window.sakura.updateConfig`，`saving` 状态会各算各的（一段在存的时候
 * 另一段的按钮还能点），背景 store 也未必跟着同步。
 *
 * 所以收敛成这一个 composable——所有段共用同一份 `config` 与 `saving`，
 * 写盘只走 `patch`。
 *
 * 用模块级单例而不是每个组件各 new 一个：`config` 必须是同一份，
 * 否则一段改了配置，另一段还拿着旧值。
 */

const config = ref<DesktopConfig | null>(null);
const saving = ref(false);

/** 加载配置。页面挂载时调一次。 */
async function load(): Promise<void> {
  try {
    config.value = await window.sakura.getConfig();
    // 背景层的状态源：配置一到就和主进程对齐。
    useWallpaperStore().apply(config.value);
  } catch {
    config.value = null;
  }
}

/**
 * 从外部整体替换配置。
 *
 * 托盘菜单、歌词窗口按钮也会改配置，它们通过广播推过来，
 * 走这里保持三处状态一致。
 *
 * 不重新 `apply` 壁纸：那条广播来自歌词/托盘相关操作，改的是歌词字段，
 * 壁纸值没动。而 `apply` 会把 store 里正在拖动的预览值冲掉——
 * 用户拖着背景模糊滑杆时，托盘那边切一次歌词开关就会把滑杆弹回去。
 */
function replace(next: DesktopConfig): void {
  config.value = next;
}

/**
 * 替换配置并同步背景层。
 *
 * 给「背景图本身变了」的场景用（选图、移除）：这时候必须让
 * store 知道新的文件名，否则背景层还挂着上一张图。
 *
 * 和 `replace` 分开是因为两者的触发源不同——选图是用户主动操作，
 * 此时不存在「正在拖动」的预览要保护。
 */
function applyConfig(next: DesktopConfig): void {
  config.value = next;
  useWallpaperStore().apply(next);
}

/**
 * 提交一处改动。
 *
 * 主进程会清洗数值（模糊取整、透明度收敛），所以以它返回的为准回写，
 * 不做乐观更新——否则用户会看到自己拖到的值被悄悄改掉。
 */
async function patch(change: DesktopConfigPatch, message: string): Promise<void> {
  const toast = useToast();
  saving.value = true;
  try {
    config.value = await window.sakura.updateConfig(change);
    useWallpaperStore().apply(config.value);
    toast.success(message);
  } catch (caught) {
    toast.error(caught instanceof Error ? caught.message : '保存失败');
  } finally {
    saving.value = false;
  }
}

export function useSettings() {
  return { config, saving, load, replace, applyConfig, patch };
}
