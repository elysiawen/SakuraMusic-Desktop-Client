# DLNA 投放（桌面端）

把 Sakura Music 的音频投到局域网里的 DLNA 渲染器（电视、音箱、Soundbar……），
**音频由渲染器自己去 CDN 取，服务器不承担任何音频流量。**

Web 端不做：SSDP 是本地链路组播（`239.255.255.250:1900`），浏览器发不了 UDP，
也跨不了公网。这部分只能在桌面端与安卓端做。

---

## 为什么是直连 CDN

实测（2026-12，生产站 `music.elysia.cc` 的真实签名地址）：

| 请求方式 | QQ CDN | 网易云 CDN |
|---|---|---|
| 裸请求（无任何头） | 200 | 200 |
| 仅 UA | 200 | 200 |
| 仅 Referer | 200 | 200 |
| 完整防盗链头 | 200 | 200 |

**两个平台的 CDN 都不校验 Referer，也不绑定请求 IP** —— 网关签出的地址从另一个 IP
请求照样能拿到音频字节。所以把 `direct.url` 原样交给渲染器即可：

```
渲染器 ──(自己去拉)──► 平台 CDN
   ▲
   │ 只有几百字节的 play/resolve JSON
网关（VPS）
```

服务器上行音频流量 = 0。代价是每次投送都要重新 `play/resolve`（CDN 地址有时效，实测 5 分钟）。

---

## 目录

```
src/main/lan/dlna/
├─ xml.ts        转义/反转义、按标签取值、SOAP Fault 解析
├─ soap.ts       SOAP 客户端（超时、Fault 提取、不信 Content-Type）
├─ discovery.ts  SSDP 搜索 + NOTIFY 监听 + 本机网卡枚举
├─ renderer.ts   设备描述解析 + AVTransport/RenderingControl 封装
├─ didl.ts       DIDL-Lite 构建（标题/歌手/专辑/封面/时长）
├─ mime.ts       音频容器嗅探（不信上游 Content-Type）
├─ manager.ts    渲染器缓存、描述 TTL、失败重取
└─ ipc.ts        IPC 通道注册

src/main/lan/playable.ts   投送编排（与 Cast 共用：解析地址、嗅探容器、选路）
```

---

## 关键设计决策

### 1. MIME 必须按文件头嗅探，不能信上游

实测发现两个平台的 CDN 会**把无损流标错**：

| 请求档位 | 实际容器 | CDN 返回的 Content-Type |
|---|---|---|
| qq/high | MP3 | `audio/mpeg` ✅ |
| qq/lossless | **FLAC** | `audio/x-ogg` ❌ |
| netease/high | MP3 | `audio/mpeg` ✅ |
| netease/lossless | **FLAC** | `audio/mpeg` ❌ |

DLNA 渲染器严格按 `protocolInfo` 里的 MIME 选解码器。所以 `mime.ts` 读前 64 字节判断
真实容器（认 `fLaC` / `ID3` / `OggS` / `RIFF` / `ftyp` / 裸 MPEG 帧同步）。

注意用 `audio/x-flac` 而**不是** `audio/flac`：实测那台电视的 `GetProtocolInfo` 只列了
前者，后者会被拒绝。

### 2. 封面：压到 300×300，并降级到 http

- 网易云原图 **232 KB**，加 `?param=300y300` 后 **9.8 KB**（设备对封面体积有隐含上限）；
- 统一把 `https://` 降级成 `http://`：老式渲染器经常只认 http，而两个图床都支持两种协议；
- 实测电视能正常显示封面（元数据经 `GetMediaInfo` 回读确认）。

### 3. 音量：`0` 是合法值，必须和「没读到」分开

```ts
// 错误写法：静音会被误判成读取失败，然后重置成默认音量 → 用户被吓一跳
const volume = Number(raw) || fallback;

// 正确写法
const volume = raw === null ? null : clamp(Number(raw), 0, 100);
```

`mute` 同理：`0` = 未静音，`1` = 静音，不能用真值判断。

另外 **`SetMute` 和 `SetVolume` 是两个独立维度**：静音后 `GetVolume` 仍返回原值（比如 25），
不会变成 0。取消静音必须靠 `SetMute(0)`。

### 4. 音量状态不能只靠缓存

实测那台电视的音量在几小时内被外部改过两次（3 → 5 → 0），全程没有代码调用 `SetVolume`。
原因可能是遥控器、电视自己的 UI、或息屏行为。

所以**每次打开面板都要重新读一次**，不能信网关侧缓存。

### 5. 「正在放什么」有协议边界

| 场景 | 能读到吗 |
|---|---|
| 我们投过去的流 | ✅ 标题/歌手/专辑/进度/时长（`GetMediaInfo` 回读 DIDL） |
| 设备本地 App 在放的东西 | ❌ 读不到（`NrTracks` 保持 0） |
| 别人用手机 DLNA 投到同一台设备 | ⚠️ 能读到，但会顶掉我们的状态 |

DLNA 只有一个 `InstanceID 0` 播放通道，谁投谁覆盖。这是 AVTransport 的固有设计。

### 6. 用轮询，不用 GENA 订阅

GENA（`SUBSCRIBE` + callback URL）能做到实时，但**回调地址必须能被设备访问**。
网关在 VPS，回调要么绕 NAT 回环 + 证书，要么指向局域网机器（Windows 防火墙默认拦入站）。
轮询 1–3 秒一次 `GetPositionInfo` 是几十字节的局域网请求，开销可忽略。

### 7. 续播必须带确认，不能投完就 seek 一次

「从当前播放位置接着投」是用户默认的期待，但**投送成功不等于设备能定位**：
`SetAVTransportURI` 返回 200 只代表设备收下了 URL，此刻它多半还在 `TRANSITIONING`。
这时候发 `Seek`，电视会回 `701 Transition not available` 或静默丢弃——声音从 0 开始，
用户听到的就是「投上去从头放」。

所以续播走 `stores/lan/resume.ts` 的 `resumeAt`：

1. **立刻发一次 seek**（不等读进度，把「从头放」的窗口压到最短）；
2. 每 300ms 读一次设备进度，没到位就补发 seek；
3. 进度落到目标 ±3 秒就收手，最多 6 轮（约 2 秒）。

目标小于 1 秒时直接返回，一次 seek 都不发——那是「从头放」，而部分设备对
`Seek(0)` 反而会回 Fault。Cast 侧用同一套（接收器在 `IDLE` → `BUFFERING`
之间收到的 SEEK 同样会被丢弃）。

---

## 已知问题

### ⚠️ FLAC 投放：仅在走网关代理时成功

实测结论（同一台 Redmi 电视、同一份 47.4 MB / 24bit FLAC）：

| 路径 | 结果 |
|---|---|
| 网关代理（`https://music.elysia.cc/api/stream?t=…`） | ✅ 3/3 稳定播放 |
| CDN 直连（`http://m701.music.126.net/…flac`） | ❌ `STOPPED`，电视发出 `Range: bytes=0-` 后放弃 |
| 本地 HTTP 服务（同样的字节） | ❌ 同上 |
| 本地 HTTPS + 自签证书 | ❌ 同上 |

**已排除的因素**（都单独测过）：

- 位深（24bit / 16bit 都失败）
- MIME 声明（`audio/x-flac` / `audio/flac` / `audio/mpeg` 都失败）
- URL 扩展名（`/t.flac` / `/stream` / `/api/stream?t=` 都失败）
- Range 支持（`Accept-Ranges: bytes`、206、完整 200 都失败）
- `ETag` / `Last-Modified`（补上后仍失败）
- 协议（http / https 都失败）
- 字节内容（代理与直连返回的头 64 字节完全一致，`fLaC` 魔数相同）

**尚未查明**代理路径为何能成功。当前推测是 nginx 侧对响应做了某种封装（分块方式、
连接保持、或 `eo-cache-status` 相关行为），使电视的解码器走了不同分支。这个结论需要
在生产服务器上抓包对比才能确认。

**当前实现的行为**：`lan/playable.ts` 会先嗅探 MIME，然后尝试直连；如果渲染器声明支持该 MIME
但播放失败，界面应给出提示。**MP3（standard / high）不受此问题影响，可以正常直连。**

### 其他

- **Windows 防火墙**：桌面端如果要做「本地中继」（把 CDN 流转发给设备），需要放行入站端口。
  非管理员会话加不了规则（`New-NetFirewallRule` 会被拒）。当前实现不依赖中继，所以不受影响。
- **跨网段**：SSDP 过不了路由器。设备在不同子网时用 `addByLocation` 手填地址兜底。
- **单播放通道**：别人投屏会顶掉我们的状态。

---

## IPC 接口

全部在 `window.sakura.dlna` 下（见 `src/shared/ipc.ts` 的 `DlnaApi`）：

| 方法 | 说明 |
|---|---|
| `discover(timeoutMs?)` | 扫描局域网，缺省 3 秒 |
| `known()` | 取上次扫描结果，不重新发组播 |
| `addByLocation(location)` | 手填地址接入 |
| `localAddresses()` | 本机网卡地址（提示当前网段） |
| `cast(rendererId, track, quality?)` | 投一首歌 |
| `nowPlaying(rendererId)` | 读当前在放什么 |
| `getVolume(rendererId)` | **只读**音量 |
| `setVolume(rendererId, volume)` | 设音量，回读实际值 |
| `setMute(rendererId, mute)` | 静音开关 |
| `play/pause/stop/seek` | 传输控制 |

---

## 实测记录

设备：`Sakura.小文的Redmi 智能电视 A Pro 55英寸`（`hyperDLNA`，`192.168.50.218:49152`）

```
SSDP 发现        ✅ MediaRenderer:1 精确命中；20 秒内收到 92 条 NOTIFY
服务解析         ✅ AVTransport / RenderingControl / ConnectionManager 齐全
MP3 直连投送     ✅ pos 正常推进，服务器零带宽
封面显示         ✅ 用户确认屏幕上可见
Seek             ✅ 目标 00:01:30 → 实际 00:01:31
Pause / Play     ✅ PAUSED_PLAYBACK → PLAYING
音量读 / 写      ✅ 0–100，回读一致
GetCurrentTransportActions  ✅ Play,Pause,Stop,Seek,Next,Previous
Sink 协议        ✅ 51 条
FLAC 直连        ❌ 见「已知问题」
FLAC 走代理      ✅ 3/3 成功
```
