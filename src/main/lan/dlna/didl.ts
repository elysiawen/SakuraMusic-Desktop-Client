import { escapeXml } from './xml';

/**
 * DIDL-Lite 元数据构建。
 *
 * 这是「电视上显示什么」的全部来源：不塞 DIDL 就只有音频在响，屏幕上是一片空白。
 * 实测那台 Redmi 电视在只给 `<dc:title>` 时是能放的，但没有封面、没有专辑、没有时长。
 *
 * 三个实测得出的关键约束：
 *
 * 1. **`albumArtURI` 用 http，不用 https**：老式 DLNA 设备经常只支持 http。
 * 2. **网易云封面必须加 `?param=300y300`**：原图 232 KB，压完 9.8 KB。设备对封面
 *    体积/尺寸常有隐含上限，大图在部分设备上会不显示。
 * 3. **`protocolInfo` 的 MIME 必须与真实容器一致**：传 `audio/x-flac` 而不是
 *    `audio/flac`，后者在实测设备上被直接拒绝。
 */

export interface DidlTrack {
  /** 稳定 id，随便给个不重复的即可（部分设备用它做缓存键）。 */
  id: string;
  title: string;
  /** 已拼好的歌手串（多歌手用 ` / ` 连接）。 */
  artist: string;
  album: string;
  /** 封面原图地址；本模块负责降级与压缩。 */
  cover: string | null;
  durationMs: number;
}

export interface DidlResource {
  url: string;
  /** 必须与音频真实容器一致，见文件头注释。 */
  mime: string;
  /** 可选：CDN 给的文件总字节数。部分设备靠它算进度条，但要多一次 HEAD。 */
  size?: number;
}

/** 毫秒转 DLNA 的 `H:MM:SS.000`。注意小时位不补零。 */
export function formatDidlDuration(durationMs: number): string {
  const total = Math.max(0, Math.floor(durationMs / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.000`;
}

/**
 * 处理封面地址。
 *
 * - 网易云（`music.126.net`）：追加 `?param=300y300` 让它返回缩略图，实测 232 KB → 9.8 KB；
 * - 统一把 `https://` 降级成 `http://`：老式渲染器只认 http，而这两个图床都同时支持。
 *
 * **幂等。**
 *
 * 这个函数会被调用两次：`playable.ts` 的 `castTrack` 先归一化一次
 * 填进 `track.cover`，`buildDidlLite` 里又归一化一次。不做幂等判断的话
 * 最终地址是 `...jpg?param=300y300&param=300y300`——同一参数重复，
 * 网易云图床对重复参数的处理不确定（部分路径返回原图或 400），
 * 「封面缩到 9.8 KB」的设计目标落空，部分电视直接不显示封面。
 */
export function normalizeCoverUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  let out = url.trim();
  if (!out) return null;

  if (/music\.126\.net/i.test(out) && !/[?&]param=/i.test(out)) {
    out += (out.includes('?') ? '&' : '?') + 'param=300y300';
  }

  return out.replace(/^https:\/\//i, 'http://');
}

/** 拼 DIDL-Lite。`res@protocolInfo` 的格式固定为 `http-get:*:<mime>:*`。 */
export function buildDidlLite(track: DidlTrack, resource: DidlResource): string {
  const cover = normalizeCoverUrl(track.cover);
  const duration = formatDidlDuration(track.durationMs);
  const sizeAttr = resource.size && resource.size > 0 ? ` size="${resource.size}"` : '';

  return (
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
    'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ' +
    'xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/">' +
    `<item id="${escapeXml(track.id)}" parentID="0" restricted="1">` +
    `<dc:title>${escapeXml(track.title)}</dc:title>` +
    `<dc:creator>${escapeXml(track.artist)}</dc:creator>` +
    `<upnp:artist>${escapeXml(track.artist)}</upnp:artist>` +
    `<upnp:album>${escapeXml(track.album)}</upnp:album>` +
    (cover ? `<upnp:albumArtURI dlna:profileID="JPEG_TN">${escapeXml(cover)}</upnp:albumArtURI>` : '') +
    '<upnp:class>object.item.audioItem.musicTrack</upnp:class>' +
    `<res protocolInfo="http-get:*:${resource.mime}:*" duration="${duration}"${sizeAttr}>` +
    escapeXml(resource.url) +
    '</res>' +
    '</item>' +
    '</DIDL-Lite>'
  );
}

/** 空元数据。有些设备在 Stop / 清空时要求传空串，不能传一个空 DIDL。 */
export const EMPTY_DIDL = '';
