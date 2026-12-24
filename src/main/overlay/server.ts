import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { OverlayState, OverlayStatus } from '@shared/ipc';
import {
  ADVANCED_PRESETS,
  defaultOverlayConfig,
  OVERLAY_PRESETS,
  sanitizeOverlayConfig,
  type OverlayConfig,
} from '@shared/overlay';
import { handleCover } from '../cache/cover';
import { getConfig, saveConfig } from '../config/store';
import { OVERLAY_CUSTOMIZE_PAGE } from './customizePage';
import { OVERLAY_PAGE } from './page';

/**
 * OBS 叠加层本地服务。
 *
 * 只监听 127.0.0.1，不暴露到局域网：OBS 的浏览器源和客户端在同一台机器上，
 * 没有必要监听 0.0.0.0。页面走 SSE（/events）拿播放快照与外观配置，封面复用
 * 主进程已有的 `/media/cover` 缓存链路（/cover 只取当前曲目的封面，不接受任意
 * URL，避免被当成通用代理）。
 *
 * 路由：
 *   /           浏览器里的自定义页（可视化调样式 + 实时预览）
 *   /overlay    叠加页面（填进 OBS 浏览器源；?preview=1 时无播放也显示示例）
 *   /events     SSE：config / state 事件
 *   /api/config GET 读配置，POST 保存配置并广播
 *   /api/meta   GET 默认配置与预设组合
 *   /state      GET 当前播放快照 JSON
 *   /cover      GET 当前曲目封面（走主进程封面缓存）
 */

const HOST = '127.0.0.1';
const HEARTBEAT_MS = 15000;
const MAX_TEXT_LENGTH = 512;
// 配置里可能带多份 CSS 预设（单份最长 16KB、最多 25 条），32KB 很快会被撑爆，
// 这里放宽到 1MB；仍然只监听本机回环地址。
const MAX_BODY_BYTES = 1024 * 1024;

function emptyState(): OverlayState {
  return {
    hasTrack: false,
    title: '',
    artist: '',
    album: '',
    cover: null,
    playing: false,
    position: 0,
    duration: 0,
    sentAt: Date.now(),
    themeColor: '#5b8cff',
  };
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, MAX_TEXT_LENGTH) : '';
}

function finite(value: unknown, fallback = 0): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/** 渲染进程推来的快照在主进程再收一遍：只保留展示字段并截断长度。 */
export function sanitizeOverlayState(raw: unknown): OverlayState {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<OverlayState>;
  const cover = typeof input.cover === 'string' && /^https?:\/\//i.test(input.cover)
    ? input.cover.slice(0, 2048)
    : null;
  return {
    hasTrack: input.hasTrack === true,
    title: text(input.title),
    artist: text(input.artist),
    album: text(input.album),
    cover,
    playing: input.playing === true,
    position: Math.max(0, finite(input.position)),
    duration: Math.max(0, finite(input.duration)),
    sentAt: finite(input.sentAt, Date.now()),
    themeColor: /^#[0-9a-f]{6}$/i.test(String(input.themeColor ?? ''))
      ? String(input.themeColor)
      : '#5b8cff',
  };
}

let server: Server | null = null;
let generation = 0;
let running = false;
let listeningPort = 0;
let configuredPort = 17890;
let overlayConfig: OverlayConfig = defaultOverlayConfig();
let lastError = '';
let state: OverlayState = emptyState();
let heartbeat: NodeJS.Timeout | null = null;
const clients = new Set<ServerResponse>();

function ssePayload(): string {
  return `event: state\ndata: ${JSON.stringify(state)}\n\n`;
}

function sseConfigPayload(): string {
  return `event: config\ndata: ${JSON.stringify(overlayConfig)}\n\n`;
}

function writeToClients(payload: string): void {
  for (const res of clients) {
    if (res.writableEnded || res.destroyed) {
      clients.delete(res);
      continue;
    }
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
    }
  }
}

function broadcast(): void {
  writeToClients(ssePayload());
}

function broadcastConfig(): void {
  writeToClients(sseConfigPayload());
}

export function pushOverlayState(raw: unknown): void {
  state = sanitizeOverlayState(raw);
  broadcast();
}

export function getOverlayStatus(): OverlayStatus {
  const port = running ? listeningPort : configuredPort;
  return {
    running,
    port,
    url: `http://${HOST}:${port}/overlay`,
    ...(lastError ? { error: lastError } : {}),
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function sendHtml(req: IncomingMessage, res: ServerResponse, html: string): void {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    // 页面只加载自身资源：封面经同源 /cover 代理，不直连外网。
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self'",
  });
  if (req.method === 'HEAD') res.end();
  else res.end(body);
}

function hostAllowed(req: IncomingMessage, port: number): boolean {
  // 防 DNS rebinding：只接受本机地址的 Host。
  const host = String(req.headers.host ?? '').toLowerCase();
  return (
    host === `127.0.0.1:${port}` ||
    host === `localhost:${port}` ||
    host === `[::1]:${port}`
  );
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    const fail = (reason: string): void => {
      if (settled) return;
      settled = true;
      reject(new Error(reason));
    };
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // 不再缓存后续数据，但也不立刻 destroy 请求：把请求体读空，
        // 保证 413 响应能正常写回，而不是让客户端看到连接被重置。
        chunks.length = 0;
        fail('too_large');
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', () => fail('read_error'));
  });
}

function handleSse(req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  });
  res.write('retry: 2000\n\n');
  res.write(sseConfigPayload());
  res.write(ssePayload());
  clients.add(res);
  const cleanup = (): void => {
    clients.delete(res);
  };
  req.on('close', cleanup);
  res.on('error', cleanup);
}

async function handleConfigApi(
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
): Promise<void> {
  if (req.method === 'GET' || req.method === 'HEAD') {
    sendJson(res, 200, overlayConfig);
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'GET, HEAD, POST' });
    res.end();
    return;
  }
  /*
   * 防跨站请求伪造：只接受 JSON 请求（会触发 CORS 预检，恶意页面无法直接提交），
   * 并且 Origin 必须是本机自定义页本身。Host 校验只能防 DNS rebinding，
   * 防不住恶意网页用 no-cors + text/plain 往本机端口发 POST。
   */
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    sendJson(res, 415, { error: 'unsupported_media_type' });
    return;
  }
  const origin = String(req.headers.origin ?? '').toLowerCase();
  if (origin) {
    const allowedOrigins = [
      `http://${HOST}:${port}`,
      `http://localhost:${port}`,
      `http://[::1]:${port}`,
    ];
    if (!allowedOrigins.includes(origin)) {
      sendJson(res, 403, { error: 'forbidden_origin' });
      return;
    }
  }
  let raw: unknown;
  try {
    raw = await readJsonBody(req);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'bad_request';
    sendJson(res, reason === 'too_large' ? 413 : 400, { error: reason });
    return;
  }
  const next = sanitizeOverlayConfig(raw);
  overlayConfig = next;
  // 先广播再落盘：所有已连接的叠加页面（OBS 浏览器源等）尽快换样式，不被写盘耗时拖慢。
  broadcastConfig();
  saveConfig({ obsOverlayConfig: next });
  sendJson(res, 200, next);
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
): Promise<void> {
  if (!hostAllowed(req, port)) {
    sendJson(res, 403, { error: 'forbidden' });
    return;
  }

  const url = new URL(req.url ?? '/', `http://${HOST}`);
  const pathname = url.pathname;

  if (pathname === '/api/config') {
    await handleConfigApi(req, res, port);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return;
  }

  if (pathname === '/api/meta') {
    sendJson(res, 200, {
      default: defaultOverlayConfig(),
      presets: OVERLAY_PRESETS,
      advancedPresets: ADVANCED_PRESETS,
    });
    return;
  }

  if (pathname === '/') {
    sendHtml(req, res, OVERLAY_CUSTOMIZE_PAGE);
    return;
  }

  if (pathname === '/overlay') {
    sendHtml(req, res, OVERLAY_PAGE);
    return;
  }

  if (pathname === '/events') {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.end();
      return;
    }
    handleSse(req, res);
    return;
  }

  if (pathname === '/state') {
    sendJson(res, 200, state);
    return;
  }

  if (pathname === '/cover') {
    if (!state.cover) {
      sendJson(res, 404, { error: 'cover_missing' });
      return;
    }
    const coverUrl = new URL(`http://${HOST}/cover`);
    coverUrl.searchParams.set('url', state.cover);
    await handleCover(req, res, coverUrl);
    return;
  }

  sendJson(res, 404, { error: 'not_found' });
}

function closeClients(): void {
  for (const res of clients) {
    try {
      res.end();
    } catch {
      // ignore
    }
  }
  clients.clear();
}

function stopServer(): void {
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
  closeClients();
  running = false;
  listeningPort = 0;
  const current = server;
  server = null;
  if (current) {
    try {
      current.close();
    } catch {
      // ignore
    }
  }
}

/**
 * 按配置启停叠加层服务。
 *
 * 开关或端口变化时都会调用：关掉就停，端口变了先停旧的再起新的。
 * 同一个端口且已在运行时什么都不重启，只把配置变化推给已连接的页面。
 */
export function syncOverlayServer(enabled: boolean, port: number): void {
  configuredPort = port;

  const nextConfig = getConfig().obsOverlayConfig;
  const configChanged = JSON.stringify(nextConfig) !== JSON.stringify(overlayConfig);
  overlayConfig = nextConfig;

  if (!enabled) {
    generation += 1;
    stopServer();
    lastError = '';
    return;
  }
  // 同端口且已在运行：不重启服务、不打断 OBS 的 SSE 连接。
  if (running && listeningPort === port) {
    if (configChanged) broadcastConfig();
    return;
  }

  const gen = ++generation;
  stopServer();
  lastError = '';

  const srv = createServer((req, res) => {
    void route(req, res, port).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'overlay_error' });
      else res.end();
    });
  });
  server = srv;

  srv.on('error', (error: NodeJS.ErrnoException) => {
    if (gen !== generation) return;
    running = false;
    listeningPort = 0;
    lastError =
      error.code === 'EADDRINUSE'
        ? `端口 ${port} 已被占用`
        : error.message || '叠加层服务启动失败';
    console.error(`[overlay] 启动失败：${lastError}`);
    if (server === srv) server = null;
    try {
      srv.close();
    } catch {
      // ignore
    }
  });

  srv.listen(port, HOST, () => {
    if (gen !== generation) {
      try {
        srv.close();
      } catch {
        // ignore
      }
      return;
    }
    running = true;
    listeningPort = port;
    lastError = '';
    heartbeat = setInterval(() => {
      for (const res of clients) {
        if (res.writableEnded || res.destroyed) {
          clients.delete(res);
          continue;
        }
        try {
          res.write(': ping\n\n');
        } catch {
          clients.delete(res);
        }
      }
    }, HEARTBEAT_MS);
  });
}

export function closeOverlayServer(): void {
  generation += 1;
  stopServer();
}
