import { instanceArg, soap } from './soap';
import { pickTagAll, pickTagTrimmed } from './xml';

/** 等一小会儿。用于「设完音量后隔一会儿再回读」这类设备侧异步生效的场景。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 一台 DLNA 渲染器。
 *
 * 发现只给出 `LOCATION`（设备描述文档地址），真正的控制入口要从那份 XML 里挖：
 * 每个 `<service>` 带自己的 `serviceType` 与 `controlURL`，而 `controlURL` 是**相对路径**，
 * 必须相对 description 的 URL 解析——设备之间有的写 `/ctrl`，有的写 `./ctrl`，有的写全路径。
 */

export const AVT = 'urn:schemas-upnp-org:service:AVTransport:1';
export const RCS = 'urn:schemas-upnp-org:service:RenderingControl:1';
export const CM = 'urn:schemas-upnp-org:service:ConnectionManager:1';

export interface RendererDescription {
  udn: string;
  friendlyName: string;
  modelName: string;
  manufacturer: string;
  /** 服务类型 → 绝对 controlURL。 */
  controlUrls: Map<string, string>;
  /** 服务类型 → SCPD 地址（查可选动作时才需要，这里只存不用）。 */
  scpdUrls: Map<string, string>;
}

export interface TransportState {
  /** `PLAYING` / `PAUSED_PLAYBACK` / `STOPPED` / `TRANSITIONING` / `NO_MEDIA_PRESENT`。 */
  state: string;
  status: string;
}

export interface PositionInfo {
  /** `H:MM:SS`。 */
  relTime: string;
  trackDuration: string;
  trackUri: string;
  trackMetadata: string;
}

export interface MediaInfo {
  /** 0 表示当前没有载入任何媒体。 */
  nrTracks: number;
  duration: string;
  currentUri: string;
  currentUriMetadata: string;
}

export interface VolumeState {
  /** `null` 表示**没读到**，与 `0`（真的静音）必须分开。 */
  volume: number | null;
  mute: boolean | null;
}

/**
 * 把相对 controlURL 解析成绝对地址。
 *
 * `new URL(relative, base)` 已经处理了 `/abs`、`./rel`、`../up` 三种形态，
 * 不需要手写拼接逻辑。
 */
function resolveUrl(base: string, relative: string): string {
  try {
    return new URL(relative, base).toString();
  } catch {
    return relative;
  }
}

/** 拉设备描述并解析出服务表。 */
export async function describeRenderer(location: string, timeoutMs = 6000): Promise<RendererDescription> {
  const response = await fetch(location, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`设备描述返回 HTTP ${response.status}`);
  const xml = await response.text();

  const controlUrls = new Map<string, string>();
  const scpdUrls = new Map<string, string>();

  // 只认我们需要的三个服务，别的一概不解析——有些设备会列出十几个。
  const wanted = new Set([AVT, RCS, CM]);
  for (const block of pickTagAll(xml, 'service')) {
    const type = pickTagTrimmed(block, 'serviceType');
    if (!type || !wanted.has(type)) continue;
    const control = pickTagTrimmed(block, 'controlURL');
    if (control) controlUrls.set(type, resolveUrl(location, control));
    const scpd = pickTagTrimmed(block, 'SCPDURL');
    if (scpd) scpdUrls.set(type, resolveUrl(location, scpd));
  }

  const udn = pickTagTrimmed(xml, 'UDN') ?? '';
  const friendlyName = pickTagTrimmed(xml, 'friendlyName') ?? '';
  const modelName = pickTagTrimmed(xml, 'modelName') ?? '';
  const manufacturer = pickTagTrimmed(xml, 'manufacturer') ?? '';

  if (!controlUrls.has(AVT)) {
    throw new Error('该设备没有 AVTransport 服务，不能作为播放目标');
  }

  return {
    udn,
    friendlyName,
    modelName,
    manufacturer,
    controlUrls,
    scpdUrls,
  };
}

/**
 * 一台可控制的渲染器。
 *
 * 所有方法都是**幂等可重试**的只读/控制调用，不维护本地状态——真实状态永远问设备，
 * 因为用户可能用遥控器、电视自己的界面、或别的 App 改掉它。
 */
export class Renderer {
  constructor(
    readonly id: string,
    readonly address: string,
    readonly description: RendererDescription,
    readonly location: string,
  ) {}

  get name(): string {
    return this.description.friendlyName || this.description.modelName || this.address;
  }

  private controlUrl(service: string): string {
    const url = this.description.controlUrls.get(service);
    if (!url) throw new Error(`设备缺少服务 ${service}`);
    return url;
  }

  /** 载入一条媒体并从 0 开始播放。 */
  async setAvTransportUri(uri: string, metadata: string): Promise<void> {
    const args =
      `${instanceArg(0)}` +
      `<CurrentURI>${escapeForSoap(uri)}</CurrentURI>` +
      `<CurrentURIMetaData>${escapeForSoap(metadata)}</CurrentURIMetaData>`;
    const result = await soap(this.controlUrl(AVT), AVT, 'SetAVTransportURI', args);
    if (!result.ok) throw soapError('SetAVTransportURI', result);
  }

  async play(): Promise<void> {
    const result = await soap(this.controlUrl(AVT), AVT, 'Play', `${instanceArg(0)}<Speed>1</Speed>`);
    if (!result.ok) throw soapError('Play', result);
  }

  async pause(): Promise<void> {
    const result = await soap(this.controlUrl(AVT), AVT, 'Pause', instanceArg(0));
    if (!result.ok) throw soapError('Pause', result);
  }

  async stop(): Promise<void> {
    const result = await soap(this.controlUrl(AVT), AVT, 'Stop', instanceArg(0));
    if (!result.ok) throw soapError('Stop', result);
  }

  /** `target` 形如 `00:01:30`。 */
  async seek(target: string): Promise<void> {
    const args = `${instanceArg(0)}<Unit>REL_TIME</Unit><Target>${escapeForSoap(target)}</Target>`;
    const result = await soap(this.controlUrl(AVT), AVT, 'Seek', args);
    if (!result.ok) throw soapError('Seek', result);
  }

  async getTransportInfo(): Promise<TransportState> {
    const result = await soap(this.controlUrl(AVT), AVT, 'GetTransportInfo', instanceArg(0));
    if (!result.ok) throw soapError('GetTransportInfo', result);
    return {
      state: pickTagTrimmed(result.xml, 'CurrentTransportState') ?? 'UNKNOWN',
      status: pickTagTrimmed(result.xml, 'CurrentTransportStatus') ?? 'UNKNOWN',
    };
  }

  async getPositionInfo(): Promise<PositionInfo> {
    const result = await soap(this.controlUrl(AVT), AVT, 'GetPositionInfo', instanceArg(0));
    if (!result.ok) throw soapError('GetPositionInfo', result);
    return {
      relTime: pickTagTrimmed(result.xml, 'RelTime') ?? '00:00:00',
      trackDuration: pickTagTrimmed(result.xml, 'TrackDuration') ?? '00:00:00',
      trackUri: pickTagTrimmed(result.xml, 'TrackURI') ?? '',
      trackMetadata: pickTagTrimmed(result.xml, 'TrackMetaData') ?? '',
    };
  }

  /**
   * 当前载入的媒体。
   *
   * **这是我们能「看到设备在放什么」的唯一途径**：`CurrentURIMetaData` 里回的就是
   * 当初投进去的 DIDL。但它只反映「通过 DLNA 投进来的流」——用户用电视遥控器自己
   * 打开的视频不会出现在这里（`NrTracks` 会保持 0），这是协议边界，不是实现问题。
   */
  async getMediaInfo(): Promise<MediaInfo> {
    const result = await soap(this.controlUrl(AVT), AVT, 'GetMediaInfo', instanceArg(0));
    if (!result.ok) throw soapError('GetMediaInfo', result);
    const nrTracksText = pickTagTrimmed(result.xml, 'NrTracks');
    const nrTracks = nrTracksText === null ? 0 : Number(nrTracksText);
    return {
      nrTracks: Number.isFinite(nrTracks) ? nrTracks : 0,
      duration: pickTagTrimmed(result.xml, 'MediaDuration') ?? '00:00:00',
      currentUri: pickTagTrimmed(result.xml, 'CurrentURI') ?? '',
      currentUriMetadata: pickTagTrimmed(result.xml, 'CurrentURIMetaData') ?? '',
    };
  }

  /** 当前可执行的动作，例如 `Play,Pause,Stop,Seek,Next,Previous`。 */
  async getCurrentTransportActions(): Promise<string[]> {
    const result = await soap(this.controlUrl(AVT), AVT, 'GetCurrentTransportActions', instanceArg(0));
    if (!result.ok) return [];
    const raw = pickTagTrimmed(result.xml, 'Actions');
    return raw ? raw.split(',').map((item) => item.trim()).filter(Boolean) : [];
  }

  /**
   * 读音量。
   *
   * **`0` 是合法值**，必须和「没读到」区分开：写成 `Number(v) || fallback` 会把静音
   * 误判成读取失败然后重置成默认音量——用户会被突然放大的声音吓到。
   */
  async getVolume(): Promise<VolumeState> {
    const volumeResult = await soap(
      this.controlUrl(RCS),
      RCS,
      'GetVolume',
      `${instanceArg(0)}<Channel>Master</Channel>`,
    );
    const muteResult = await soap(
      this.controlUrl(RCS),
      RCS,
      'GetMute',
      `${instanceArg(0)}<Channel>Master</Channel>`,
    );

    let volume: number | null = null;
    if (volumeResult.ok) {
      const raw = pickTagTrimmed(volumeResult.xml, 'CurrentVolume');
      if (raw !== null) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) volume = Math.min(100, Math.max(0, parsed));
      }
    }

    let mute: boolean | null = null;
    if (muteResult.ok) {
      const raw = pickTagTrimmed(muteResult.xml, 'CurrentMute');
      if (raw !== null) {
        // `0` = 未静音，`1` = 静音。不能用真值判断（字符串 "0" 是真值）。
        mute = raw.trim() === '1' || raw.trim().toLowerCase() === 'true';
      }
    }

    return { volume, mute };
  }

  /** 设音量。`0`–`100`，越界会被夹住而不是报错（部分设备越界会直接拒绝）。 */
  async setVolume(volume: number): Promise<void> {
    const clamped = Math.min(100, Math.max(0, Math.round(volume)));
    const args = `${instanceArg(0)}<Channel>Master</Channel><DesiredVolume>${clamped}</DesiredVolume>`;
    const result = await soap(this.controlUrl(RCS), RCS, 'SetVolume', args);
    if (!result.ok) throw soapError('SetVolume', result);
  }

  /**
   * 设音量并确认是否真的生效。
   *
   * 为什么不能设完立刻回读：很多设备（实测那台 Redmi 电视）接受
   * `SetVolume` 后内部是**异步**生效的，紧接着的 `GetVolume` 拿到的
   * 还是旧值。早期版本据此判定「设备不支持音量调节」，把滑杆锁死了——
   * 但设备其实调得动，只是回读慢了一拍。
   *
   * 所以这里做短暂重试：等一小段时间再回读，只有**多次都读不到目标值**
   * 才认为没生效。这样既不会误判，也不会因为设备夹取上限
   * （比如只到 80）就认定失败——那种情况回读值稳定且合法，按「已生效」处理。
   */
  async setVolumeAndConfirm(
    volume: number,
    options: { attempts?: number; intervalMs?: number } = {},
  ): Promise<{ volume: VolumeState; effective: boolean }> {
    const clamped = Math.min(100, Math.max(0, Math.round(volume)));

    // 先记下改动前的值，后面用来判断「到底有没有变」。
    const before = await this.getVolume();

    await this.setVolume(clamped);

    const attempts = options.attempts ?? 4;
    const intervalMs = options.intervalMs ?? 250;

    let latest = await this.getVolume();
    // 回读值可读且与目标一致：直接确认。
    if (latest.volume === clamped) return { volume: latest, effective: true };

    /*
     * 设备夹取了自己的上限（目标 100 读回 80）：
     * 值稳定、合法，说明**调节是生效的**，只是范围不同。
     * 这种情况不能判成「不支持」，否则滑杆会被永久锁死。
     */
    const changedFromBefore = latest.volume !== null && latest.volume !== before.volume;

    for (let i = 1; i < attempts; i += 1) {
      await delay(intervalMs);
      latest = await this.getVolume();

      if (latest.volume === clamped) return { volume: latest, effective: true };
      if (latest.volume !== null && latest.volume !== before.volume) {
        return { volume: latest, effective: true };
      }
    }

    /*
     * 只有「目标值读不到、且相对改动前也毫无变化」才算不生效。
     * 判成 false 时上层只提示一次，不锁死滑杆——设备可能只是响应慢。
     */
    return { volume: latest, effective: changedFromBefore };
  }

  /**
   * 静音开关。
   *
   * 与音量是**两个独立维度**：`SetMute(1)` 之后 `GetVolume` 仍然返回原值（比如 25），
   * 不会变成 0。所以取消静音必须靠 `SetMute(0)`，不能靠「把音量调回去」。
   */
  async setMute(mute: boolean): Promise<void> {
    const args = `${instanceArg(0)}<Channel>Master</Channel><DesiredMute>${mute ? 1 : 0}</DesiredMute>`;
    const result = await soap(this.controlUrl(RCS), RCS, 'SetMute', args);
    if (!result.ok) throw soapError('SetMute', result);
  }

  /**
   * 设备支持的 Sink 协议列表。
   *
   * 用途是**在投送前判断能不能放**：实测那台电视只列 `audio/x-flac` 而没有
   * `audio/flac`，提前问一次就能避免「投过去、静默失败、用户一脸茫然」。
   */
  async getSinkProtocols(): Promise<string[]> {
    const result = await soap(this.controlUrl(CM), CM, 'GetProtocolInfo', '');
    if (!result.ok) return [];
    const sink = pickTagTrimmed(result.xml, 'Sink');
    return sink ? sink.split(',').map((item) => item.trim()).filter(Boolean) : [];
  }
}

/** 判断 Sink 列表里是否支持某个 MIME。`http-get:*:audio/x-flac:*` 这种格式。 */
export function sinkSupportsMime(protocols: string[], mime: string): boolean {
  if (protocols.length === 0) return true; // 没拿到列表就别拦着，让它试。
  const target = mime.toLowerCase();
  return protocols.some((entry) => entry.toLowerCase().includes(`:${target}:`));
}

function escapeForSoap(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function soapError(action: string, result: { status: number; faultCode?: number; faultDescription?: string; error?: string }): Error {
  if (result.faultCode !== undefined) {
    return new Error(`${action} 失败：UPnP 错误 ${result.faultCode}${result.faultDescription ? `（${result.faultDescription}）` : ''}`);
  }
  return new Error(`${action} 失败：${result.error ?? `HTTP ${result.status}`}`);
}
