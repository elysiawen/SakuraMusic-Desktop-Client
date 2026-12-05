import {
  CastConnection,
  NS_MEDIA,
  NS_RECEIVER,
  type CastMessage,
} from './protocol.js';

/**
 * Cast 设备的媒体控制。
 *
 * 与 DLNA 的关键相同点：**设备自己去拉流**。`LOAD` 里给的是
 * `contentUrl`，设备直连 CDN 取音频，服务器不参与传输——
 * 所以现成的 `direct` 直连方案可以原样复用。
 *
 * 与 DLNA 的关键不同点：
 * - 控制走一条长连接（TLS 8009），不是每步一个 HTTP 请求；
 * - 状态是**推**过来的（MEDIA_STATUS 广播），不用轮询；
 * - 必须先在设备上「启动一个接收器」，之后才有会话可控制。
 */

/** Cast 上默认的媒体接收器 id：不指定自定义 app 时都用这个。 */
const DEFAULT_RECEIVER_APP = 'CC1AD845';

/** 设备状态，字段名与 DLNA 那边对齐，方便界面共用一套渲染。 */
export interface CastStatus {
  /** 与 DLNA 的 TransportState 同名，界面不用分两套。 */
  state: 'PLAYING' | 'PAUSED_PLAYBACK' | 'STOPPED' | 'NO_MEDIA_PRESENT';
  positionSeconds: number;
  durationSeconds: number;
  title: string;
  artist: string;
  album: string;
  coverUrl: string | null;
  hasMedia: boolean;
  /** 0..1，Cast 的音量本身就是这个范围。 */
  volume: number;
  muted: boolean;
}

/** 一台可投送的 Cast 设备。 */
export interface CastDevice {
  /** 设备 id（TXT 里的 id，或回退到地址）。 */
  id: string;
  name: string;
  /** 型号，例如 Chromecast Ultra。 */
  model: string;
  host: string;
  port: number;
}

/** 交给设备的播放信息。地址已由上层解析好（直连 CDN 优先）。 */
export interface CastLoadInput {
  url: string;
  mime: string;
  title: string;
  artists: string;
  album: string;
  cover: string | null;
}

/** Cast 的 playerState 映射到 DLNA 的 TransportState 词汇。 */
function mapPlayerState(playerState: unknown): CastStatus['state'] {
  switch (playerState) {
    case 'PLAYING':
      return 'PLAYING';
    case 'PAUSED':
      return 'PAUSED_PLAYBACK';
    case 'BUFFERING':
      // 缓冲中归到播放态：界面显示「缓冲中」比「已停止」更接近事实。
      return 'PLAYING';
    case 'IDLE':
      return 'STOPPED';
    default:
      return 'NO_MEDIA_PRESENT';
  }
}

/** 从 media 对象里抠出元数据。Cast 的字段名是 camelCase。 */
function readMediaInfo(media: Record<string, unknown> | undefined): {
  title: string;
  artist: string;
  album: string;
  coverUrl: string | null;
} {
  const metadata = media?.metadata as Record<string, unknown> | undefined;
  if (!metadata) return { title: '', artist: '', album: '', coverUrl: null };

  const images = metadata.images as Array<{ url?: string }> | undefined;
  return {
    title: typeof metadata.title === 'string' ? metadata.title : '',
    artist: typeof metadata.artist === 'string' ? metadata.artist : '',
    album: typeof metadata.albumName === 'string' ? metadata.albumName : '',
    coverUrl: images?.[0]?.url ?? null,
  };
}

/**
 * 一台已连接的 Cast 设备。
 *
 * 生命周期：`connect()` → `launch()` → 若干控制 → `close()`。
 * 连接要复用：每次控制都重连会让设备闪一下接收器界面。
 */
export class CastSession {
  private connection: CastConnection;
  private mediaSessionId = 0;
  private status: CastStatus | null = null;
  /** 当前音量：Cast 的 SET_VOLUME 要传完整 level，得记住当前值。 */
  private volume = 0.5;
  private muted = false;
  private closed = false;

  constructor(readonly device: CastDevice) {
    this.connection = new CastConnection(device.host, device.port);
  }

  /** 建立连接。失败时抛错，上层决定是否重试。 */
  async connect(): Promise<void> {
    await this.connection.connect();
    // 状态是推过来的：连上就挂一个监听，后续所有 GET_STATUS 都靠它刷新。
    this.connection.onMessage((message) => this.onMessage(message));
  }

  private onMessage(message: CastMessage): void {
    if (message.namespace !== NS_MEDIA) return;
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(message.payload) as Record<string, unknown>;
    } catch {
      return;
    }

    const status = json.status as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(status) || status.length === 0) {
      // 空数组表示「没有媒体在放」。
      if (Array.isArray(status)) {
        this.status = {
          state: 'NO_MEDIA_PRESENT',
          positionSeconds: 0,
          durationSeconds: 0,
          title: '',
          artist: '',
          album: '',
          coverUrl: null,
          hasMedia: false,
          volume: this.volume,
          muted: this.muted,
        };
      }
      return;
    }

    const entry = status[0];
    if (typeof entry.mediaSessionId === 'number') this.mediaSessionId = entry.mediaSessionId;

    const volumeInfo = entry.volume as Record<string, unknown> | undefined;
    if (typeof volumeInfo?.level === 'number') this.volume = volumeInfo.level;
    if (typeof volumeInfo?.muted === 'boolean') this.muted = volumeInfo.muted;

    const media = entry.media as Record<string, unknown> | undefined;
    const info = readMediaInfo(media);
    const duration = typeof media?.duration === 'number' ? media.duration : 0;

    this.status = {
      state: mapPlayerState(entry.playerState),
      positionSeconds: typeof entry.currentTime === 'number' ? entry.currentTime : 0,
      durationSeconds: duration,
      ...info,
      hasMedia: media !== undefined,
      volume: this.volume,
      muted: this.muted,
    };
  }

  /**
   * 在设备上启动媒体接收器。
   *
   * 已经启动过就复用：重复 LAUNCH 会让电视重新加载接收器界面。
   */
  async launch(timeoutMs = 10000): Promise<void> {
    const existing = await this.requestReceiverStatus(timeoutMs).catch(() => null);
    const apps = existing?.applications as Array<Record<string, unknown>> | undefined;
    const running = apps?.find((app) => app.appId === DEFAULT_RECEIVER_APP);
    if (running && typeof running.transportId === 'string') {
      this.connection.transportId = running.transportId;
      return;
    }

    const wait = this.connection.waitFor(
      (message) =>
        message.namespace === NS_RECEIVER &&
        (message.json.type === 'RECEIVER_STATUS' || message.json.type === 'LAUNCH_ERROR'),
      timeoutMs,
    );

    this.connection.send(NS_RECEIVER, this.connection.receiverId, {
      type: 'LAUNCH',
      appId: DEFAULT_RECEIVER_APP,
      requestId: Date.now() % 100000,
    });

    const response = await wait;
    if (response.json.type === 'LAUNCH_ERROR') {
      throw new Error(`设备拒绝启动接收器：${String(response.json.reason ?? '未知原因')}`);
    }

    const status = response.json.status as Record<string, unknown> | undefined;
    const list = status?.applications as Array<Record<string, unknown>> | undefined;
    const app = list?.find((item) => item.appId === DEFAULT_RECEIVER_APP);
    if (!app || typeof app.transportId !== 'string') {
      throw new Error('设备没有返回接收器会话');
    }

    this.connection.transportId = app.transportId;
    // 连上会话通道，否则后续 LOAD 会被忽略。
    this.connection.send(NS_MEDIA, app.transportId, { type: 'CONNECT' });
  }

  private async requestReceiverStatus(
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const wait = this.connection.waitFor(
      (message) =>
        message.namespace === NS_RECEIVER && message.json.type === 'RECEIVER_STATUS',
      timeoutMs,
    );
    this.connection.send(NS_RECEIVER, this.connection.receiverId, {
      type: 'GET_STATUS',
      requestId: Date.now() % 100000,
    });
    const response = await wait;
    return (response.json.status as Record<string, unknown>) ?? {};
  }

  /**
   * 装载一首歌。
   *
   * `contentUrl` 必须是设备能直接访问的地址：这里给的是 CDN 直连地址，
   * 设备自己去取，不经过我们的服务器。
   */
  async load(track: CastLoadInput, timeoutMs = 15000): Promise<void> {
    const wait = this.connection.waitFor(
      (message) =>
        message.namespace === NS_MEDIA &&
        (message.json.type === 'MEDIA_STATUS' || message.json.type === 'LOAD_FAILED'),
      timeoutMs,
    );

    this.connection.send(NS_MEDIA, this.connection.transportId, {
      type: 'LOAD',
      requestId: Date.now() % 100000,
      autoplay: true,
      currentTime: 0,
      media: {
        contentId: track.url,
        streamType: 'BUFFERED',
        contentType: track.mime,
        metadata: {
          type: 0, // GENERIC
          metadataType: 0,
          title: track.title,
          artist: track.artists,
          albumName: track.album ?? '',
          images: track.cover ? [{ url: track.cover }] : [],
        },
      },
    });

    const response = await wait;
    if (response.json.type === 'LOAD_FAILED') {
      throw new Error('设备加载音频失败（可能是格式不支持）');
    }
  }

  /** 发一条媒体控制指令。 */
  private mediaCommand(payload: Record<string, unknown>): void {
    this.connection.send(NS_MEDIA, this.connection.transportId, {
      ...payload,
      mediaSessionId: this.mediaSessionId,
      requestId: Date.now() % 100000,
    });
  }

  play(): void {
    this.mediaCommand({ type: 'PLAY' });
  }

  pause(): void {
    this.mediaCommand({ type: 'PAUSE' });
  }

  stop(): void {
    this.mediaCommand({ type: 'STOP' });
  }

  seek(seconds: number): void {
    this.mediaCommand({ type: 'SEEK', currentTime: Math.max(0, seconds) });
  }

  /** 主动要一次状态：轮询或刚连上时用。 */
  async refresh(timeoutMs = 6000): Promise<CastStatus | null> {
    const wait = this.connection.waitFor(
      (message) => message.namespace === NS_MEDIA && message.json.type === 'MEDIA_STATUS',
      timeoutMs,
    );
    this.connection.send(NS_MEDIA, this.connection.transportId, {
      type: 'GET_STATUS',
      mediaSessionId: this.mediaSessionId,
      requestId: Date.now() % 100000,
    });
    await wait.catch(() => null);
    return this.status;
  }

  /** 最近一次推送的状态；还没收到过就是 null。 */
  getStatus(): CastStatus | null {
    return this.status;
  }

  /**
   * 调音量。
   *
   * Cast 要求传完整 level，不能传增量，所以从缓存里取当前值再改。
   */
  setVolume(level: number): void {
    this.volume = Math.min(1, Math.max(0, level));
    this.connection.send(NS_RECEIVER, this.connection.receiverId, {
      type: 'SET_VOLUME',
      volume: { level: this.volume },
      requestId: Date.now() % 100000,
    });
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.connection.send(NS_RECEIVER, this.connection.receiverId, {
      type: 'SET_VOLUME',
      volume: { muted },
      requestId: Date.now() % 100000,
    });
  }

  /** 退出投放：停掉接收器，设备回到主界面。 */
  async release(): Promise<void> {
    try {
      this.connection.send(NS_RECEIVER, this.connection.receiverId, {
        type: 'STOP',
        sessionId: this.connection.transportId,
        requestId: Date.now() % 100000,
      });
    } catch {
      // 连接可能已经断了，忽略。
    }
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connection.close();
  }

  get isClosed(): boolean {
    return this.closed;
  }
}
