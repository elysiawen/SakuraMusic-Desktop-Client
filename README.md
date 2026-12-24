**English** | [简体中文](README.zh-CN.md)

# Sakura Music Desktop

The desktop client for Sakura Music — Windows / macOS / Linux.

Built with Electron + Vue 3 + TypeScript + Vite + Pinia. This is a **standalone repo** separate from the web client; both communicate with the same backend gateway over HTTP. The UI is designed ground-up for desktop and does not reuse web components.

## Current Status

**Foundations**
- Three-process Electron architecture: main process + preload + renderer
- Local BFF (bound to `127.0.0.1` only): `/api` reverse proxy, SSE passthrough, media streaming with HTTP Range. The page itself is served from the `sakura://app` custom scheme in both dev and release
- Session cookies are encrypted at rest via `safeStorage` and kept in the local SQLite database; third-party platform credentials are stored only on the gateway (encrypted) and never reach the client
- First-run server configuration, self-signed certificate detection, and SHA-256 fingerprint display
- Login / register / logout, session persistence, automatic redirect to login on 401
- Frameless custom title bar with drag region and window controls; the login and server-setup pages use the same bar
- Desktop three-pane shell: sidebar, right-side player / queue / lyrics panels, bottom player bar
- Six color themes × light / dark / follow-system, sakura petals background, global toast system
- **Custom wallpaper**: use your own image behind the whole window, with blur / opacity / scrim sliders. The picked file is copied into `userData/wallpapers` and named by content hash, so moving or deleting the original won't break the next launch. It is served through `sakura://app/wallpaper/<file>` by the main-process protocol handler, which only accepts a single-segment hashed filename (blocking `../` traversal)
- **Adjustable UI blur**: the appearance section is split into three tabs — Body / Sidebar / Player bar — each showing only its own sliders. Sidebar and player bar have independent blur and opacity; when unset they fall back to "theme default blur" (22px light / 28px dark), giving a three-level chain: individual surface → global → theme default. Each level is a `var(--override, var(--fallback))`; the dark theme overrides `-base` rather than `--glass-blur` itself, otherwise the user override would be bypassed and the slider would do nothing in dark mode
- **Adjustable player-bar opacity**: the bottom bar's background alpha (30%–100%, default 84%); lowering it lets content show through. It uses `color-mix` against `--bg` rather than a hardcoded rgba, so it doesn't turn milky in dark mode. The bar's **height is deliberately fixed** — it is a layout baseline (toasts position with `calc(var(--player-h) + 22px)`, cover size depends on it), and making it adjustable would drag a chain of coupling along with it
- The appearance section has exactly **one** "reset to defaults": hanging a "follow theme" button off each of four settings costs more attention to read than the sliders themselves. It greys out when everything is already default, and resetting clears those eight numbers without touching the wallpaper the user picked

**Browse & Playback**
- Home discovery, unified search, quality picker with per-quality file sizes
- Queue, shuffle, repeat, previous / next, media session / SMTC integration
- Full-screen lyrics with clickable artist and album links, shown as an in-app overlay by default or in a **separate full-screen player window**; a compact **desktop lyric bar** (borderless, always-on-top, transparent) is also available and can be locked (click-through) with its position remembered across launches
- Room / follow tracks are enriched on demand while playing: artist and album IDs, available qualities and their sizes

**Now Playing styles**
Five full-screen layouts, switchable from the player bar's style menu and lazy-loaded on first use:
- **经典 (Classic)** — cover and lyrics side by side, colors follow the active theme
- **沉浸 (Immersive)** — oversized centered lyrics over a real-time WebGL2 fluid field and spectrum
- **雾笺 (Nebbia)** — rain running down a window; lyrics are written onto the glass stroke by stroke
- **绘光 (Lumiere)** — stage spotlights and light beams sweeping the lyrics (PixiJS)
- **町景 (Machi)** — a 3D night street (convenience store / gas station / Kowloon bar) with lyrics painted on in-scene screens (three.js), plus a camera / focus / depth-of-field control bar

All five share one shell for expand / collapse and cross-fade. Everything is rendered locally; no audio or lyric data leaves the machine.

The five full-screen layouts can also be opened in a **standalone player window** (`?window=nowplaying`) — at most one at a time, frameless on Windows and hidden-inset on macOS; it shares playback state with the main window and is mutually exclusive with the in-app overlay.

**Library & Offline**
- Favorites, play history, local playlists, offline playback of downloaded tracks
- User-initiated downloads are written to a local library with a per-track index (key, platform, requested and actual quality, size). Files are fetched over the same path as playback — a CDN direct link with anti-leech headers, falling back to the gateway stream — and written to a `.part` file first, then renamed only on success, so an interrupted download never leaves a half-indexed file. The real audio container is sniffed from the file header, so lossless streams mislabeled `application/octet-stream` land as `.flac` rather than `.bin`. Downloaded tracks stream back to the player from the local BFF (`/offline/stream/<key>`).
- User-initiated downloads have **no storage cap**; only automatically cached audio and cover art are LRU-bounded

**Listen Together & Devices**
- Server-authoritative playback in rooms: the local player is mirrored back every 250 ms, so transport actions are reported to the server instead of being applied locally
- Multi-device presence rides a single SSE connection. State is broadcast sparsely (only on play / pause / track / queue / mode / volume / follow changes, plus a drift-correcting resync) and progress is inferred from a server-clock offset, so there is no periodic resync traffic. Remote control of another device covers play / pause / next / previous / seek / volume / mode, queue operations (jump, remove, append) and **take-over** (the target hands its queue and position back). **Follow** mirrors another device's playback; follow chains resolve to the source so mirrors don't stack, and a 15 s grace period tolerates momentary reconnects without breaking sync.
- Personal radio is mutually exclusive with Listen Together **only on the device holding the room seat**: a spectator device (another device on the same account is playing) can still start and continue its own radio; creating / joining / taking the seat back still requires leaving the radio first

**Local Casting** (DLNA + Google Cast)
- Any mix of DLNA (UPnP AVTransport) and Google Cast devices can be cast to simultaneously — both protocol stacks funnel through a shared `RemoteOutput` interface, merged at the player by a **fanout output** that behaves like a single device. Transport actions (play / pause / seek / track change) broadcast to every alive child; if one fails the others keep going.
- Each device card has its own volume slider — devices are independently adjustable. The bottom-bar volume slider broadcasts the same value to every device. Individual cards can also be removed mid-stream (power button on the card); the remaining devices continue unaffected. Clicking the top-bar cast chip (next to search, with a breathing green dot) retakes audio to the local player.
- Device lifecycle: `activeIds` tracks what the user is actively casting to. When a poller hits its failure threshold (`maxFailures`, per device), the dead renderer is removed from `activeIds`, dropped from the fanout group, and an error toast fires — if that was the last device, the player detaches and resumes locally. Manual removal (card power button) uses `silent=true` so no toast is shown. `detachRemote()` clears `remote` **before** releasing, so UI (top-bar chip, bottom-bar remote status) updates instantly; the device Stop/Pause is fired out-and-forget.
- Player-side remote operations are protected by a `remoteVolumeIntentUntil` window (currently **3 s**): after the player sets volume on a device, poller reads during that window are classified as "intent value", "pre-intent old value", or "somebody changed it" — so slider positions don't bounce back while the device catches up asynchronously, but real remote control (e.g. a physical TV remote changing volume) can still be detected and synced back.
- Track-end detection for remote play does **not** rely on "progress == duration" (DLNA devices often zero both after playout). Instead the per-device `EvidenceBook` accumulates signals: peak position, longest reported duration, and a stall counter. Tail evidence has two independent sources — position reaching the tail, or wall-clock play time proving the track played through (covers renderers whose `RelTime` is stuck at zero). The tail check is the shared precondition, so pausing mid-track never advances; past it, the state word decides: `PAUSED_PLAYBACK` uses a tighter tail tolerance, while `PLAYING` / `TRANSITIONING` need consecutive stalled samples. A device is never permanently disqualified by having reported a pause once — many renderers stop on `PAUSED_PLAYBACK` at end of track rather than `STOPPED`.
- **Resume is confirmed, not fire-and-forget**: a successful cast only means the device accepted the URL, not that it can seek yet (`SetAVTransportURI` usually leaves it in `TRANSITIONING`). A `Seek` sent then is faulted or silently dropped, and audio starts at 0. `resumeAt` therefore fires one seek immediately, then re-reads device position every 300 ms and re-sends until it lands within ±3 s (max 6 rounds). DLNA and Cast share this path. The resume baseline comes from `preciseTime()` (element clock), not the `timeupdate`-driven `currentTime`.
- Pollers are per-device with independent failure counts. `restartOnStart: true` (Cast) clears counts on each cast; `restartOnStart: false` (DLNA) clears once at `start()` so a fresh cast isn't penalized by stale failures. Dead devices are filtered out of the alive set, so they can't block the EvidenceBook end-of-track decision.

**Interaction conventions**
- All browsing lists share one track row implementation: a three-dot button or right-click opens the same menu, with "Add to playlist" kept in a submenu
- Sidebar playlists support right-click / three-dot as well (open, edit info, delete with confirmation)
- Errors — including login / register and server-setup failures — go through the global toast instead of inline boxes

## Windows Taskbar Preview

Windows only. Hovering the taskbar icon shows a self-drawn 320×200 card (cover, title, artist) and a thumbnail toolbar with previous / play-pause / next buttons.

- The main process uses `koffi` FFI to call DWM (`DwmSetWindowAttribute`, `DwmSetIconicThumbnail`) and `ITaskbarList3::ThumbBarAddButtons` / `ThumbBarUpdateButtons`. `WM_COMMAND` arrives through `BrowserWindow.hookWindowMessage`, so Chromium's own window procedure is left intact.
- The renderer paints the card on a canvas, converts pixels to bottom-up premultiplied BGRA, and pushes them over IPC; the main process scales them into a 32 bpp DIB section sized to DWM's request.
- Button commands go through the same `useTransport` layer as the in-app controls — including in Listen Together rooms, where the server is authoritative, so a taskbar click never gets reverted by the room mirror.
- Toggle in `Settings → Taskbar Preview` and in the tray menu (Windows only); enabled by default.
- Verifying requires a real Windows session: DWM only sends `WM_DWMSENDICONICTHUMBNAIL` while the thumbnail is actually visible.
- macOS / Linux keep the system title bar and have no thumbnail toolbar; this feature is skipped entirely.

## OBS Overlay

A local overlay server renders the current track as a transparent web page designed for **OBS browser sources** (works in any tool that can embed a URL). Toggle it in `Settings → Desktop → OBS Overlay`.

- The server binds to `127.0.0.1` only (default port 17890, configurable 1025–65535). Point an OBS browser source at `http://127.0.0.1:17890/overlay` — transparent background, cover / title / artist / album / progress bar, updating live over SSE. `?preview=1` shows sample content when nothing is playing.
- A visual customization page lives at `http://127.0.0.1:17890/` (open it from the settings entry): real-time preview, six built-in presets (frosted card / bottom subtitle bar / minimal text / vinyl / poster / neon stage), plus per-field controls for layout, position, offsets, colors, blur, radius, scale, fonts, enter/exit animations, spinning cover, hide-on-pause and more.
- Two editing modes: **simple** (form controls + optional extra CSS) and **advanced** (form disabled entirely, pure hand-written CSS starting from a full runnable template, with built-in effect presets). Both support user-saved presets. Saving broadcasts to every connected overlay page first — OBS restyles immediately — then persists to disk.
- The accent color follows the player theme by default; the page receives a live `--theme` variable so advanced CSS can key off it.
- Routes: `/overlay` (OBS page), `/` (customize page), `/events` (SSE: state / config), `/api/config` (GET / POST), `/api/meta` (defaults + presets), `/state` (playback snapshot JSON), `/cover` (current track cover through the existing cover cache).
- Security: loopback-only binding; `Host` header validation blocks DNS rebinding; config POST requires `application/json` with a same-host `Origin` (a plain cross-site form POST can't reach it); both pages ship a strict CSP; state and config are re-sanitized through a whitelist before use. `/cover` only serves the current track's cover — it is not a generic proxy.

## Local Data & Storage

Main-process metadata lives in a single SQLite database, `sakura.db`, under Electron's `userData` directory. It uses Electron's built-in `node:sqlite` (WAL mode) — no native modules, rebuilds or `asarUnpack` needed — and on POSIX the file is created with `0600` permissions. Content itself is kept as files; renderer UI preferences still use `localStorage`.

| Table | Contents |
| --- | --- |
| `kv` | Desktop config (server URL, cache limits, device id, window bounds / position / maximized state) and the session token. The session token is encrypted with `safeStorage`. |
| `offline_items` | Download index: platform / track ids, quality, size and the relative filename. |
| `response_cache` | Detail JSON responses with TTLs, kept for offline fallback. |
| `media_cache` | Audio / cover metadata only: total length, MIME type, bytes and last-accessed time. |

**Media files and lyric content are never stored in the database.** Lyrics are cached as one JSON response per track in `sakura-cache/lyric/*.json` (the file's mtime is its save time), with a configurable freshness window and a stale copy for offline fallback. Fully cached audio, cover images and downloaded tracks remain on disk (`sakura-cache/audio/*.audio`, `sakura-cache/cover/*.img`, and the chosen download folder) and are still served by the local BFF over HTTP Range. Audio / cover size reporting and LRU eviction run on SQL; downloads still write a `.part` file first and are renamed only on success.

The app has not been released, so there is no import or cleanup for pre-release JSON files. To reset to a clean state, delete `sakura.db` (or the whole `userData` directory); lyric caches live in `sakura-cache/lyric` and are removed by clearing the lyric cache in Settings.

## Tech Stack

- **Shell**: Electron 38 (main + preload + renderer), electron-vite, electron-builder
- **UI**: Vue 3.5 (`<script setup>`), Pinia, Vue Router, TypeScript
- **Graphics**: hand-written WebGL2 shaders (沉浸 / 雾笺), PixiJS v8 (绘光), three.js (町景)
- **Native**: koffi FFI for Windows DWM / taskbar thumbnails; `safeStorage` for encrypted sessions
- **Storage**: SQLite via Electron's built-in `node:sqlite` (WAL) for metadata; lyrics, audio, covers and downloads stay on disk
- **Quality**: `vue-tsc` + `tsc` type checks, CDP smoke scripts under `scripts/`

## Development

```bash
npm install
npm run dev
```

In dev mode:

- The page is loaded from `sakura://app` in both dev and release — same origin, same CSP, stable `localStorage`
- In dev, the main-process protocol handler forwards static requests to Vite at `http://localhost:5173` (HMR still works) and API / media / SSE requests to the in-process BFF at `http://127.0.0.1:3210`
- The renderer never talks to Vite or the BFF directly; neither port is visible to the page

## Build

```bash
npm run typecheck   # runs both typecheck:node (tsc) and typecheck:web (vue-tsc)
npm run build
npm start            # preview the built output
npm run pack         # generate an unpacked directory for the current platform
npm run dist         # generate installers for the current platform
```

Packaging config lives in `electron-builder.yml`; artifacts land in `release/`.

App icons are derived from the Android client (`client-android`): `build/icon-source.png` is the foreground layer of the adaptive icon. Regenerate `build/icon.png` after changes:

```bash
python scripts/make-icon.py     # requires Pillow and NumPy
```

## Security Design

- Renderer: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`
- BFF binds to loopback only and rejects every request without a per-launch random token, injected by the main-process `sakura://app` handler into the internal `x-sakura-bff` header. The token never reaches the page, so other local processes cannot call `/api` even if they discover the port
- Session cookies are encrypted with `safeStorage` and stored in the main-process SQLite database; `Set-Cookie` headers are never forwarded to the renderer
- CSP lives in `index.html` as a meta tag (the same file in dev and release): scripts restricted to same-origin, audio restricted to same-origin + blob
- Self-signed certs are enabled explicitly per server; TLS verification is never disabled globally
- The OBS overlay server also binds to loopback only: `Host` validation (DNS rebinding), JSON-only POST with same-host `Origin`, strict CSP on its pages, and whitelist sanitization of all state / config input
- Third-party platform credentials are stored encrypted on the gateway only; the client never sees or persists the raw cookie

## Smoke Tests

Helper scripts live under `scripts/`:

```bash
# Minimal gateway stub (login / session / health check)
node scripts/mock-gateway.mjs

# Launch Electron with remote debugging enabled
node_modules/electron/dist/electron.exe --remote-debugging-port=9222 .

# Read page state and capture a screenshot
node scripts/cdp-smoke.mjs smoke.png

# Server setup → login → home → theme → logout flow
node scripts/cdp-flow.mjs
```

`cdp-flow.mjs` assumes the app starts at the server-setup screen. To reset to a clean state, delete `sakura.db` from the app's `userData` directory (`%APPDATA%\Sakura Music\` on Windows; the corresponding `app.getPath('userData')` directory on macOS / Linux). Media caches under `sakura-cache/` and downloaded tracks are files outside the database and can be removed separately.

## Known Limitations

- The taskbar thumbnail preview is Windows-only (Win10 / Win11) and depends on DWM
- No auto-update — users manually install new releases
- Not code-signed: Windows SmartScreen will warn, macOS requires right-click → Open
- Gateway protocol specs are maintained in the gateway repository; this repo contains only the client implementation
- M6 polish and release work is still in progress
- **Some DLNA devices' RCS service does not reflect physical remote control**: the UPnP `GetVolume` / `GetMute` calls return the last programmatic value set via SOAP rather than the actual hardware state; `SetMute` / `SetVolume` no-ops don't trigger internal state refresh; and no SSDP `upnp:event` subscription is available. Typical victims include certain Redmi TV models. In practice, Sakura's poller will keep reading the stale value and the volume slider cannot sync back from the device side; a track change (which triggers a `SetAVTransportURI`) refreshes it once. This is a device-firmware issue, not a client limitation. Google Cast devices generally report remote-control changes promptly through their protocol.

## Project Layout

```
src/
  main/        Main process: BFF, config, session, IPC, offline download + desktop lyric / now-playing windows
    lan/       DLNA IPC handler (SOAP calls, renderer discovery via SSDP)
    overlay/   OBS overlay server: SSE playback snapshot, customize page, appearance config
    db/        Local SQLite: kv (config / credentials), offline index, response + media cache metadata
    windows/   Window creation, rounded corners, Windows taskbar thumbnail preview
  preload/     Minimal desktop capabilities exposed via contextBridge
  renderer/    Vue 3 desktop UI
    stores/lan/ DLNA store, Google Cast store, fanout output (multi-device merge), polling + failure bookkeeping, per-track EvidenceBook for remote play-end detection, device-card adapter
    components/nowPlaying/
               Full-screen player styles (nowPlaying/modes, machi, nebbia, lumiere, pixi)
  shared/      Types and constants shared between main and renderer
scripts/       Dev-time smoke-test helpers
build/         Icons and other packaging resources
```

## Open Source & Acknowledgements

This client is assembled from a lot of excellent open-source work. Thanks to the maintainers and contributors of:

**Runtime & tooling**
- [Electron](https://www.electronjs.org/) — desktop shell (MIT)
- [Vue.js](https://vuejs.org/) and [Vue Router](https://router.vuejs.org/) — renderer framework (MIT)
- [Pinia](https://pinia.vuejs.org/) — state stores (MIT)
- [Vite](https://vitejs.dev/) and [electron-vite](https://electron-vite.org/) — dev server and build pipeline (MIT)
- [TypeScript](https://www.typescriptlang.org/) — type system (Apache-2.0)
- [electron-builder](https://www.electron.build/) — packaging and installers (MIT)

**Graphics**
- [PixiJS](https://pixijs.com/) — 绘光 (Lumiere) rendering (MIT)
- [three.js](https://threejs.org/) — 町景 (Machi) street scenes (MIT)
- [@chenglou/pretext](https://github.com/chenglou/pretext) — text layout used by 绘光 (MIT)

**Native**
- [koffi](https://koffi.dev/) — FFI used for Windows DWM and taskbar thumbnail APIs (MIT)

**Data**
- [AnimCJK](https://github.com/animCJK) — stroke outlines used by 雾笺 (Nebbia) for stroke-order handwriting. The graphics data derive from the Arphic PL KaitiM fonts and are distributed under the **Arphic Public License**. The license texts ship with the stroke data at [`nebbia/licenses/nebbia-strokes/`](src/renderer/src/components/nowPlaying/nebbia/licenses/nebbia-strokes).

**Visualizer styles**
The 雾笺 (Nebbia), 绘光 (Lumiere) and 町景 (Machi) visualizers are ported from the **[Folia](https://github.com/chthollyphile/folia-major)** desktop music visualizer project (`folia-major`). Many thanks to its author for the WebGL2 / PixiJS / three.js engines, the scene design, and the thoughtful details in each scene. The ports keep the rendering code faithful; only the React shell was rewritten for Vue.

## License

MIT
