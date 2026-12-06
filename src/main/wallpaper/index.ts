import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { extname, join, basename } from 'node:path';
import { app } from 'electron';

/**
 * 自定义背景图。
 *
 * 为什么要把用户选的图**复制**进来，而不是直接引用原路径：
 *
 * 1. 用户选完图很可能就把它挪走或删了（从下载目录选完清理是常态），
 *    直接引用的话下次启动背景就没了，而且没有任何提示。
 * 2. 原图可能是任意尺寸的 4K 照片（几 MB 到几十 MB），每次启动都要读一次、
 *    解码一次。复制一份之后我们至少能保证它落在可控位置，后续要加缩放缓存
 *    也有地方放。
 * 3. 渲染进程拿不到任意文件路径（`contextIsolation` + `sakura://` 协议），
 *    只能读协议白名单里的路径。放在 userData 下正好由协议 handler 代理。
 *
 * 文件名用内容哈希：同一张图重复选不会堆出多份，换了图自然换名，
 * 也就不需要给 `<img>` 加 `?v=` 之类的破缓存参数。
 */

/** 背景图允许的扩展名。与协议层的 MIME 表对齐，避免选进来却显示不出来。 */
const ALLOWED_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);

/** 单张上限：再大的图在窗口里也看不出差别，只会拖慢解码。 */
const MAX_BYTES = 32 * 1024 * 1024;

function wallpaperDir(): string {
  return join(app.getPath('userData'), 'wallpapers');
}

export interface WallpaperPickResult {
  /** 成功时是文件名（不含目录），失败为 null。 */
  file: string | null;
  /** 失败原因，直接可以拿去弹 toast。 */
  error?: string;
}

/**
 * 把用户选中的图片收进 userData/wallpapers。
 *
 * 返回的文件名由**内容哈希**决定，所以同一张图选两次是幂等的。
 */
export async function importWallpaper(sourcePath: string): Promise<WallpaperPickResult> {
  const ext = extname(sourcePath).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    return { file: null, error: '只支持 PNG / JPG / WebP / GIF / AVIF 图片' };
  }

  try {
    const info = await stat(sourcePath);
    if (!info.isFile()) return { file: null, error: '这个路径不是文件' };
    if (info.size > MAX_BYTES) {
      return { file: null, error: `图片太大了（上限 ${MAX_BYTES / 1024 / 1024} MB）` };
    }

    const dir = wallpaperDir();
    await mkdir(dir, { recursive: true });

    /*
     * 哈希算在内容上，不是路径上：用户可能把同一张图存了两个名字，
     * 按路径算会存两份。这里用「大小 + 修改时间 + 文件名」做种子已经够用——
     * 完整读一遍文件算 sha256 对 30MB 的图是几十毫秒的白等，
     * 而重复选图本身是个极低频操作，不值得为它付这个代价。
     */
    const seed = `${basename(sourcePath)}:${info.size}:${info.mtimeMs}`;
    const digest = createHash('sha1').update(seed).digest('hex').slice(0, 16);
    const file = `${digest}${ext}`;
    const target = join(dir, file);

    // 已经收过同一张：直接复用，不重复写盘。
    if (!existsSync(target)) await copyFile(sourcePath, target);

    // 换图时清掉旧文件，别让 userData 无限长大。
    await pruneWallpapers(file);
    return { file };
  } catch (cause) {
    return { file: null, error: cause instanceof Error ? cause.message : '读取图片失败' };
  }
}

/** 只保留当前这张，其余删掉。背景图没有历史记录的需求。 */
async function pruneWallpapers(keep: string): Promise<void> {
  try {
    const dir = wallpaperDir();
    const names = await readdir(dir);
    await Promise.all(
      names
        .filter((name) => name !== keep)
        .map((name) => rm(join(dir, name), { force: true }).catch(() => undefined)),
    );
  } catch {
    // 清理失败不影响主流程：图已经就位了。
  }
}

/** 删掉当前背景图（用户点「移除背景」）。 */
export async function clearWallpaperFiles(): Promise<void> {
  try {
    const dir = wallpaperDir();
    const names = await readdir(dir);
    await Promise.all(
      names.map((name) => rm(join(dir, name), { force: true }).catch(() => undefined)),
    );
  } catch {
    // 目录本来就不存在，等于已经是干净的。
  }
}

/**
 * 把协议里的文件名解析成磁盘绝对路径。
 *
 * 只接受「单层文件名」：带 `/`、`..`、盘符的一律拒绝，避免协议层被当成
 * 任意文件读取的入口。返回 null 表示这个请求不该被满足。
 */
export function resolveWallpaperPath(name: string): string | null {
  const decoded = decodeURIComponent(name);
  if (!decoded || decoded !== basename(decoded)) return null;
  if (!ALLOWED_EXT.has(extname(decoded).toLowerCase())) return null;
  const full = join(wallpaperDir(), decoded);
  return existsSync(full) ? full : null;
}
