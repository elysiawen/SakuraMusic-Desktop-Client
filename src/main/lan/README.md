# 局域网投放

把当前播放的音频投到同一网络里的设备。音频由设备自己直连 CDN 取，服务器不参与传输。

## 目录约定

```
lan/
├── playable.ts          曲目 → 可播放地址（两个协议共用）
├── localNet.ts          本机 IPv4 枚举（两个协议共用）
├── ipcGate.ts           IPC 开关闸门（两个协议共用）
├── dlna/                DLNA / UPnP
│   ├── ipc.ts           通道 + 开关闸门
│   ├── manager.ts       设备缓存与会话
│   ├── discovery.ts     SSDP 发现
│   ├── renderer.ts      AVTransport / RenderingControl
│   ├── soap.ts          SOAP 请求
│   ├── didl.ts          DIDL-Lite 元数据
│   ├── mime.ts          容器嗅探
│   ├── xml.ts           极简 XML 取值
│   └── README.md        DLNA 实测记录
└── cast/                Google Cast
    ├── ipc.ts           通道 + 开关闸门
    ├── manager.ts       设备缓存与会话
    ├── mdns.ts          mDNS 发现（自写解析器）
    ├── protocol.ts      CASTV2 帧编解码 + TLS 通道
    └── session.ts       LOAD / PLAY / PAUSE / SEEK / 音量
```

渲染进程侧（`src/renderer/src/stores/lan/`）也有三块共用件：

```
lan/
├── output.ts            RemoteOutput 契约：player 只认这个
├── deviceCard.ts        设备卡片的公共逻辑（两份 adapter 喂它）
├── polling.ts           单目标轮询 + 扫描门
├── evidence.ts          播完判定（两个协议共用）
└── registry.ts          协议注册表：视图与设置页只认这个
```

## 两个协议的差异

| | DLNA | Google Cast |
|---|---|---|
| 发现 | SSDP，`239.255.255.250:1900` | mDNS，`224.0.0.251:5353` |
| 控制 | 每步一个 HTTP SOAP 请求 | 一条 TLS 长连接（`:8009`） |
| 状态 | 轮询（1.5 秒） | 设备主动推送 |
| 投送 | `SetAVTransportURI` + `Play` | `LAUNCH` 接收器 → `LOAD` |

共同点：**都把地址交给设备，让设备自己去取**。所以 `playable.ts` 的解析逻辑两个协议共用，
直连优先、容器嗅探、代理兜底只写了一份。

## 加一套新协议

以 AirPlay 为例，主进程三步：

1. 建 `lan/airplay/`，实现 `ipc.ts`（结构照 `cast/ipc.ts`：`registerXxxIpc` / `setXxxEnabled` / `disposeXxx`，
   闸门直接用 `createIpcGate`，本机地址直接用 `localIPv4Addresses`）
2. 在 `src/main/index.ts` 接线：注册、配置变化时同步、退出时清理
3. 在 `src/shared/ipc.ts` 加 `airplayEnabled` 配置字段和 `airplay` API，preload 里补一组方法

渲染进程三步：

4. 写 `stores/lan/airplay.ts`，对外暴露 `registry.ts` 里 `LanProtocol` 约定的字段；
   轮询和扫描门用 `polling.ts` 的 `createLanPoller` / `createScanGate`，
   远端输出实现 `output.ts` 的 `RemoteOutput`
5. 写 `components/lan/AirplayDeviceCard.vue`，**只写一份 `LanCardAdapter`**，
   模板交给 `LanDeviceControls`——投放按钮、进度条、音量条、卡住提示都不用重写
6. 在 `stores/lan/registry.ts` 的 `protocols` 数组里加一项

**视图、设置页、聚合逻辑都不用改**——这正是当初把注册表抽出来的原因。
按这个流程，新协议卡片的模板部分**零行**，逻辑只剩 adapter 里那二十行字段映射。

## 配置字段命名

`<key>Enabled`，`key` 就是注册表里的 `key`。`registry.ts` 和 `initLan()` 都按这个约定拼字段名，
所以加协议时那两处不用改。

`lanEnabled` 是派生值（任一协议开启即为 true），不写进配置文件，设置页也不暴露。
