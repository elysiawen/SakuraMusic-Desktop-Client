[English](README.md) | **简体中文**

# Sakura Music Desktop

Sakura Music 的桌面客户端 —— Windows / macOS / Linux。

使用 Electron + Vue 3 + TypeScript + Vite + Pinia 构建。这是一个**独立仓库**，与 Web 客户端分开维护；两者通过 HTTP 连接同一个后端网关。界面完全为桌面端重新设计，不复用 Web 组件。

## 当前进度

**基础设施**
- Electron 三进程架构：主进程 + preload + 渲染进程
- 本地 BFF（只绑定 `127.0.0.1`）：`/api` 反向代理、SSE 透传、支持 HTTP Range 的媒体流；页面本身在 dev / release 下都由 `sakura://app` 自定义协议提供
- 会话 Cookie 由 `safeStorage` 加密后存入本地 SQLite 数据库；第三方平台凭据只加密保存在服务端，渲染进程永远拿不到凭据
- 首次启动的服务器配置、自签名证书检测与 SHA-256 指纹展示
- 登录 / 注册 / 退出、会话持久化、401 自动跳转登录页
- 无边框自定义标题栏（拖动区与窗口按钮）；登录页和服务器配置页复用同一条标题栏
- 桌面三栏外壳：侧边栏、右侧播放器 / 队列 / 歌词面板、底部播放条
- 六套配色 × 浅色 / 深色 / 跟随系统、樱花花瓣背景、全局 Toast 系统
- **自定义背景图**：可选用自己的图片铺满整窗，配模糊 / 不透明度 / 遮罩三个滑杆。选中的图会被复制进 `userData/wallpapers` 并按内容哈希命名，所以原图被挪走或删除也不影响下次启动；`sakura://app/wallpaper/<file>` 由主进程协议层代理，文件名只认单层哈希（挡住 `../` 穿越）
- **界面模糊可调**：外观区按「主体 / 侧边栏 / 播放条」分成三个页签，各自只显示自己的滑杆。侧边栏与播放条各有独立的模糊与不透明度，没单独调过时回落到「主题默认模糊」（浅色 22px / 深色 28px），形成「单个表面 → 全局 → 主题默认」的三级回退。实现上每一级都是 `var(--override, var(--fallback))`，深色主题改的是 `-base` 而不是 `--glass-blur` 本身——否则 override 会被绕过，滑杆在深色下就失效了
- **播放条透明度可调**：底部播放条的底色不透明度（30%–100%，默认 84%），调低会让底下的内容透上来。用 `color-mix` 与 `--bg` 混合而不是写死 rgba，深色主题下才不会发白。播放条**高度刻意保持固定**——它是布局基准（toast 用 `calc(var(--player-h) + 22px)` 定位、封面尺寸也依赖它），做成可调会牵动一串联动，收益不如代价
- 外观区只有**一个**「恢复默认」：四项设置各挂一个「跟随主题」按钮，光是读那些按钮就比读滑杆费劲。全都还是默认值时它自动灰掉；重置只清那八个数值，不动用户选的背景图

**浏览与播放**
- 首页发现、统一搜索、带各音质文件大小的音质选择器
- 队列、随机播放、循环、上一首 / 下一首、媒体会话 / SMTC 集成
- 全屏歌词支持点击歌手与专辑链接，默认是应用内覆盖层，也可在**独立的全屏播放窗口**中打开；另有紧凑的**桌面歌词条**（无边框、置顶、透明），可锁定（鼠标穿透）且位置在多次启动间记忆
- 一起听 / 跟随曲目在播放时按需补全：歌手与专辑 ID、可用音质及其大小

**播放页样式**
五种全屏布局，可从播放条的样式菜单切换，首次使用时才懒加载：
- **经典** —— 封面与歌词左右分栏，颜色跟随当前主题
- **沉浸** —— 超大居中歌词，背后是实时 WebGL2 流体场与频谱
- **雾笺** —— 雨滴沿车窗滑落；歌词按笔顺一笔一笔写到玻璃上
- **绘光** —— 舞台追光与光束扫过歌词（PixiJS）
- **町景** —— 三维深夜街景（便利店 / 加油站 / 城寨酒吧），歌词写在场景内的招牌屏上（three.js），附带镜头 / 对焦 / 景深控制条

五种样式共用同一套展开 / 收起与交叉淡化外壳。所有内容都在本地渲染，音频与歌词数据不会离开这台机器。

五种全屏布局也能在**独立播放窗口**（`?window=nowplaying`）中打开 —— 同时最多一个，Windows 无边框、macOS 隐藏内嵌标题栏；它与主窗口共享播放状态，并与应用内覆盖层互斥。

**曲库与离线**
- 收藏、播放历史、本地歌单、已下载曲目的离线播放
- 用户主动下载会写入带每曲目索引（key、平台、请求与实际音质、大小）的本地曲库。文件走与播放相同的取流路径 —— 带防盗链头的 CDN 直连，失败回退网关流 —— 先写入 `.part` 文件，仅成功后才改名，因此中断的下载绝不会留下半个被索引的文件。真实音频容器由文件头嗅探得到，所以被误标为 `application/octet-stream` 的无损流会落为 `.flac` 而非 `.bin`。已下载曲目经本地 BFF（`/offline/stream/<key>`）回放给播放器。
- 用户主动下载**不设存储上限**；只有自动缓存的音频与封面受 LRU 限制

**一起听与多设备**
- 房间内以服务端为权威：本地播放器每 250 ms 回镜一次，播放操作上报服务端而不是本地直接执行
- 多设备在线复用同一条 SSE 连接。状态稀疏广播（仅在播放 / 暂停 / 换歌 / 队列 / 模式 / 音量 / 跟随关系变化时，外加一次纠偏重同步），进度由服务端时钟偏移推算，因此没有周期性的对表流量。对另一台设备的远程控制涵盖播放 / 暂停 / 上一首 / 下一首 / seek / 音量 / 模式，队列操作（跳播、移除、追加）与**接管**（目标把队列与进度交回本机）。**跟随**镜像另一台设备的播放；跟随链会解析到源头，避免层层镜像叠加；15 秒宽限期容忍瞬断重连而不打断同步。
- 私人电台只与「本机占着一起听席位」互斥：同账号另一台设备在放时本机是旁观，可照常开电台、续播；本机在听电台时，创建 / 加入 / 转到本机这些占席位的动作仍需先退出电台

**局域网投送**（DLNA + Google Cast）
- DLNA（UPnP AVTransport）与 Google Cast 设备可以任意组合同时投送 —— 两个协议栈都通过共享的 `RemoteOutput` 接口流出，在播放端由**fanout 输出**合并成「一台设备」来操作。播放 / 暂停 / seek / 换歌广播到每一台存活的子设备，其中一台失败其余继续。
- 每张设备卡片有自己的音量滑杆 —— 各设备可独立调音量。底栏滑杆把同一个值广播到全部设备。投放中途也能单独退出（卡片电源键），其余设备不受影响继续放。点击顶栏的投送胶囊（搜索框旁边、带呼吸绿点）把声音收回本机。
- 设备生命周期：`activeIds` 跟踪用户正在投送的设备。某台 Poller 失败到阈值（`maxFailures`，按设备独立计数）后，从 `activeIds` 和 fanout 组里摘掉、弹错误 toast；如果是最后一台，player 自动 detach 收回本机。手动退出（卡片电源键）用 `silent=true` 不弹 toast。`detachRemote()` **先清 `remote` 再发 Stop/Pause**，所以 UI（顶栏胶囊、底栏远端状态）瞬间响应，停止指令 fire-and-forget。
- 播放器侧远端音量操作由 `remoteVolumeIntentUntil` 窗口（当前 **3 秒**）保护：player 对设备下发 SetVolume 后，窗口内的 poller 读取被分类为「intent 值」「intent 之前的旧值」「有人改过了」—— 这样设备异步生效延迟时滑杆不会弹回去，但遥控器改音量这类真实变更仍能检测并同步回来。
- 远端播完判定**不依赖「进度 == 时长」**（DLNA 设备播完后经常把两者一起归零）。改用每设备的 `EvidenceBook` 累积证据：最远进度、设备报过的最长时长、停滞轮数。「到过尾部」有两条独立来源——进度走到尾部，或墙钟证明整首确实放完了（兜住 `RelTime` 恒为 0 的设备）。尾部判据是所有分支的共同前提，所以暂停在歌中间不会被误判；过了这一关才按状态词细分：`PAUSED_PLAYBACK` 用更紧的尾部容差，`PLAYING` / `TRANSITIONING` 则要求连续停滞若干轮。设备**不会**因为报过一次暂停就被永久取消资格——不少渲染器放完停在 `PAUSED_PLAYBACK` 而不是 `STOPPED`。
- **续播带确认**：投送成功只代表设备收下了 URL，不代表它已经能定位（`SetAVTransportURI` 之后它多半还在 `TRANSITIONING`）。此时发 Seek 会被回 Fault 或静默丢弃，声音从 0 开始。所以 `resumeAt` 会立刻发一次 seek，然后每 300ms 读一次设备进度、没到位就补发，落到目标 ±3 秒才收手（最多 6 轮）。DLNA 与 Cast 共用这一套。续播基准取 `preciseTime()`（元素精确时钟），不是 `timeupdate` 驱动的 `currentTime`。
- Poller 按设备独立失败计数。`restartOnStart: true`（Cast）每次投送都清零；`restartOnStart: false`（DLNA）在 `start()` 时清一次，避免新投送被旧失败连累。死掉的设备在 alive 集合里被过滤，不会挡住 EvidenceBook 的播完判定。

**交互约定**
- 所有浏览列表共用同一套曲目行实现：三点按钮或右键打开同一个菜单，「添加到歌单」收在子菜单里
- 侧边栏歌单同样支持右键 / 三点（打开、编辑信息、二次确认后删除）
- 错误提示（包括登录 / 注册与服务器配置失败）统一走全局 Toast，不再用内联提示框

## Windows 任务栏预览

仅 Windows。鼠标悬停任务栏图标时，显示一张自绘的 320×200 卡片（封面、标题、歌手），以及带上一首 / 播放暂停 / 下一首按钮的缩略图工具栏。

- 主进程通过 `koffi` FFI 调用 DWM（`DwmSetWindowAttribute`、`DwmSetIconicThumbnail`）与 `ITaskbarList3::ThumbBarAddButtons` / `ThumbBarUpdateButtons`。`WM_COMMAND` 经 `BrowserWindow.hookWindowMessage` 到达，Chromium 自己的窗口过程保持原样。
- 渲染进程用 canvas 绘制卡片，将像素转换为自下而上的预乘 BGRA，再通过 IPC 推送；主进程按 DWM 请求的尺寸缩放成 32 bpp 的 DIB。
- 按钮命令与界面内控件走同一个 `useTransport` 层 —— 包括以服务端为权威的一起听房间，因此任务栏点击不会被房间镜像回滚。
- 可在 `设置 → 任务栏预览` 与托盘菜单中开关（仅 Windows）；默认开启。
- 验证需要真实的 Windows 会话：只有缩略图真正可见时 DWM 才会发送 `WM_DWMSENDICONICTHUMBNAIL`。
- macOS / Linux 保留系统标题栏，没有缩略图工具栏；该功能完全跳过。

## OBS 叠加层

本地叠加层服务把当前播放内容渲染成一个透明网页，专为 **OBS 浏览器源**设计（任何能嵌网页的工具都能用）。在 `设置 → 桌面 → OBS 叠加层` 中开启。

- 服务只监听 `127.0.0.1`（默认端口 17890，可配置为 1025–65535）。把 OBS 浏览器源指向 `http://127.0.0.1:17890/overlay` 即可 —— 透明背景，显示封面 / 歌名 / 歌手 / 专辑 / 进度条，经 SSE 实时更新。`?preview=1` 在无播放时显示示例内容。
- 可视化自定义页在 `http://127.0.0.1:17890/`（设置页可一键打开）：实时预览，内置六套预设（毛玻璃卡片 / 底部字幕条 / 极简文字 / 黑胶唱片 / 竖版海报 / 霓虹舞台），以及排列方向、对齐位置、偏移、配色、模糊、圆角、缩放、字体、出入场动画、封面旋转、暂停隐藏等逐项控件。
- 两种编辑模式：**简单**（表单控件 + 可选追加 CSS）与**高级**（表单整体停用，纯手写 CSS，默认填入一份完整可运行的模板作为起点，另有内置效果预设）。两种模式都支持保存自己的预设。保存时先广播给所有已连接的叠加页面 —— OBS 立即换样式 —— 再落盘。
- 强调色默认跟随播放器主题；页面会收到实时写入的 `--theme` 变量，高级 CSS 可以直接引用。
- 路由：`/overlay`（OBS 页）、`/`（自定义页）、`/events`（SSE：state / config）、`/api/config`（GET / POST）、`/api/meta`（默认值 + 预设）、`/state`（播放快照 JSON）、`/cover`（当前曲目封面，复用已有封面缓存）。
- 安全：仅绑定回环地址；校验 `Host` 头防 DNS rebinding；配置 POST 仅接受 `application/json` 且 `Origin` 必须为本机（跨站表单 POST 打不进来）；两个页面都带严格 CSP；state 与配置在使用前都经白名单清洗。`/cover` 只服务当前曲目封面 —— 不是通用代理。

## 本地数据存储

主进程的结构化数据集中在一个 SQLite 数据库 `sakura.db` 里，位于 Electron 的 `userData` 目录。使用 Electron 内置的 `node:sqlite`（WAL 模式），不需要 native 模块、rebuild 或 `asarUnpack`；POSIX 下库文件权限为 `0600`。内容本身仍以文件保存；渲染进程的界面偏好使用 `localStorage`。

| 表 | 内容 |
| --- | --- |
| `kv` | 桌面配置（服务器地址、缓存额度、设备标识、窗口尺寸 / 位置 / 最大化状态）、会话令牌；令牌值由 `safeStorage` 加密。 |
| `offline_items` | 下载索引：平台 / 曲目 ID、音质、大小与相对文件名。 |
| `response_cache` | 带 TTL 的歌曲详情 JSON 响应，供断网回退。 |
| `media_cache` | 仅音频 / 封面元数据：完整长度、MIME、字节数、最近访问时间。 |

**媒体文件与歌词内容一律不入库。** 歌词按曲目缓存为 `sakura-cache/lyric/*.json` 的 JSON 响应文本，文件 mtime 即保存时间，按设置里的保留天数判断新鲜度，过期后仍留作断网回退。整首缓存的音频、封面图与已下载曲目仍以文件形式留在磁盘（`sakura-cache/audio/*.audio`、`sakura-cache/cover/*.img` 与用户选择的下载目录），仍由本地 BFF 通过 HTTP Range 流式返回。音频 / 封面的用量统计与 LRU 淘汰走 SQL；下载依旧先写 `.part` 文件，成功后才改名。

项目尚未发布，代码中没有旧版 JSON 的导入或清理逻辑。要重置到干净状态，删除 `sakura.db`（或整个 `userData` 目录）即可；歌词缓存位于 `sakura-cache/lyric`，可在设置页清理歌词缓存。

## 技术栈

- **外壳**：Electron 38（主进程 + preload + 渲染进程）、electron-vite、electron-builder
- **界面**：Vue 3.5（`<script setup>`）、Pinia、Vue Router、TypeScript
- **图形**：手写 WebGL2 着色器（沉浸 / 雾笺）、PixiJS v8（绘光）、three.js（町景）
- **原生**：koffi FFI 调用 Windows DWM / 任务栏缩略图；`safeStorage` 加密会话
- **存储**：Electron 内置 `node:sqlite`（WAL 模式）存结构化数据；歌词、音频、封面与下载文件仍留在磁盘
- **质量**：`vue-tsc` + `tsc` 类型检查、`scripts/` 下的 CDP 冒烟脚本

## 开发

```bash
npm install
npm run dev
```

开发模式下：

- dev / release 的页面都从 `sakura://app` 加载：同一 origin、同一份 CSP、`localStorage` 稳定
- dev 时主进程协议层把静态请求转发给 Vite（`http://localhost:5173`，HMR 照常工作），把 API / 媒体 / SSE 请求转发给进程内 BFF（`http://127.0.0.1:3210`）
- 渲染进程不直接访问 Vite 或 BFF，这两个端口对页面不可见

## 构建

```bash
npm run typecheck   # 同时运行 typecheck:node（tsc）与 typecheck:web（vue-tsc）
npm run build
npm start            # 预览构建产物
npm run pack         # 生成当前平台的未打包目录
npm run dist         # 生成当前平台的安装包
```

打包配置位于 `electron-builder.yml`；产物输出到 `release/`。

应用图标由 Android 客户端（`client-android`）派生：`build/icon-source.png` 是自适应图标的前景层。修改后重新生成 `build/icon.png`：

```bash
python scripts/make-icon.py     # 需要 Pillow 与 NumPy
```

## 安全设计

- 渲染进程：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`
- BFF 只绑定回环地址，并拒绝所有不带令牌的请求：令牌每次启动随机生成，由主进程的 `sakura://app` 协议层注入内部 `x-sakura-bff` 请求头，页面拿不到 —— 即使其他本地进程扫到了端口也无法调用 `/api`
- 会话 Cookie 由 `safeStorage` 加密后存入主进程的 SQLite 数据库；`Set-Cookie` 响应头永远不会转发给渲染进程
- CSP 以 meta 标签写在 `index.html` 里（dev / release 同一份文件）：脚本限制为同源，音频限制为同源 + blob
- 自签名证书按服务器显式启用；从不全局关闭 TLS 校验
- OBS 叠加层服务同样只绑定回环地址：`Host` 校验（防 DNS rebinding）、POST 仅接受 JSON 且 `Origin` 必须为本机、页面带严格 CSP、所有 state / 配置输入经白名单清洗
- 第三方平台凭据只加密保存在服务端，桌面端不落盘；渲染进程拿不到原始 cookie

## 冒烟测试

辅助脚本位于 `scripts/`：

```bash
# 最小网关桩（登录 / 会话 / 健康检查）
node scripts/mock-gateway.mjs

# 以远程调试模式启动 Electron
node_modules/electron/dist/electron.exe --remote-debugging-port=9222 .

# 读取页面状态并截图
node scripts/cdp-smoke.mjs smoke.png

# 服务器配置 → 登录 → 首页 → 主题 → 退出 的完整流程
node scripts/cdp-flow.mjs
```

`cdp-flow.mjs` 假设应用从服务器配置页启动。要重置到干净状态，删除应用 `userData` 目录下的 `sakura.db`（Windows 上是 `%APPDATA%\Sakura Music\`，macOS / Linux 上是对应的 `app.getPath('userData')` 目录）。`sakura-cache/` 中的媒体缓存与已下载曲目不在数据库里，需要的话另行删除。

## 已知限制

- 任务栏缩略图预览仅支持 Windows（Win10 / Win11），且依赖 DWM
- 没有自动更新 —— 用户需手动安装新版本
- 未做代码签名：Windows SmartScreen 会提示警告，macOS 需要右键 → 打开
- 网关协议规范维护在网关仓库中；本仓库只包含客户端实现
- M6 的打磨与发布工作仍在进行中
- **部分 DLNA 设备的 RCS 服务不反映物理遥控器操作**：UPnP `GetVolume` / `GetMute` 返回的是最近一次通过 SOAP 写入的值而非硬件真实状态，`SetMute` / `SetVolume` no-op 不会触发设备内部状态刷新，也没有 SSDP `upnp:event` 订阅可用。典型如某些 Redmi 电视。实际表现是 Sakura 的 poller 会一直读到旧值，音量滑杆无法从设备侧同步回来；换歌时（触发 `SetAVTransportURI`）会刷新一次。这是设备固件问题，不是客户端限制。Google Cast 设备通常能及时上报遥控器操作。

## 目录结构

```
src/
  main/        主进程：BFF、配置、会话、IPC、离线下载与桌面歌词 / 播放窗口
    lan/       DLNA IPC 处理器（SOAP 调用、SSDP 发现渲染设备）
    overlay/   OBS 叠加层服务：SSE 播放快照、自定义页、外观配置
    db/        本地 SQLite：kv（配置 / 凭据）、离线索引、响应与媒体缓存元数据
    windows/   窗口创建、圆角、Windows 任务栏缩略图预览
  preload/     通过 contextBridge 暴露的最小桌面能力
  renderer/    Vue 3 桌面界面
    stores/lan/ DLNA store、Google Cast store、fanout 输出（多设备合并）、轮询 + 失败计数、每曲目 EvidenceBook（远端播完判定）、设备卡片 adapter
    components/nowPlaying/
               全屏播放页样式（nowPlaying/modes、machi、nebbia、lumiere、pixi）
  shared/      主进程与渲染进程共享的类型与常量
scripts/       开发期冒烟测试辅助脚本
build/         图标与其他打包资源
```

## 开源项目与致谢

这个客户端建立在大量优秀的开源工作之上。感谢以下项目的维护者与贡献者：

**运行时与工具链**
- [Electron](https://www.electronjs.org/) —— 桌面外壳（MIT）
- [Vue.js](https://vuejs.org/) 与 [Vue Router](https://router.vuejs.org/) —— 渲染层框架（MIT）
- [Pinia](https://pinia.vuejs.org/) —— 状态管理（MIT）
- [Vite](https://vitejs.dev/) 与 [electron-vite](https://electron-vite.org/) —— 开发服务器与构建流水线（MIT）
- [TypeScript](https://www.typescriptlang.org/) —— 类型系统（Apache-2.0）
- [electron-builder](https://www.electron.build/) —— 打包与安装包（MIT）

**图形**
- [PixiJS](https://pixijs.com/) —— 绘光（Lumiere）渲染（MIT）
- [three.js](https://threejs.org/) —— 町景（Machi）街景（MIT）
- [@chenglou/pretext](https://github.com/chenglou/pretext) —— 绘光使用的文字排版（MIT）

**原生**
- [koffi](https://koffi.dev/) —— 调用 Windows DWM 与任务栏缩略图 API 的 FFI（MIT）

**数据**
- [AnimCJK](https://github.com/animCJK) —— 雾笺（Nebbia）笔顺书写所用的笔画轮廓数据。其图形数据源自 Arphic PL KaitiM 字体，以 **Arphic Public License** 分发。许可证原文随笔顺数据一同发布，见 [`nebbia/licenses/nebbia-strokes/`](src/renderer/src/components/nowPlaying/nebbia/licenses/nebbia-strokes)。

**播放页样式**
雾笺（Nebbia）、绘光（Lumiere）与町景（Machi）三种可视化移植自 **[Folia](https://github.com/chthollyphile/folia-major)** 桌面音乐可视化项目（`folia-major`）。非常感谢原作者提供 WebGL2 / PixiJS / three.js 引擎、场景设计与其中大量细致的巧思。移植保留了渲染代码的原貌，只把 React 外壳改写成了 Vue。

## 许可证

MIT
