/**
 * 浏览器里的叠加层自定义页（`/`）。
 *
 * 左侧是分组控件（由内联脚本按 schema 生成），右侧用 iframe 嵌 `/overlay?preview=1`
 * 做实时预览；每次修改防抖后 POST 到 `/api/config`，主进程落盘并广播给
 * 所有已连接的叠加页面（含 OBS 浏览器源），所以 OBS 那边不用重新加载。
 */
export const OVERLAY_CUSTOMIZE_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Sakura Music 叠加层自定义</title>
<style>
  * { box-sizing: border-box; }
  :root { --accent: #5b8cff; }
  html, body { margin: 0; padding: 0; }
  body {
    min-height: 100vh;
    background: #0f1117;
    color: #e7e9f2;
    font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 20px 26px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
    background: rgba(15, 17, 23, 0.92);
  }
  .brand { display: flex; align-items: center; gap: 14px; min-width: 0; }
  .logo {
    display: flex;
    width: 42px;
    height: 42px;
    flex: none;
    align-items: center;
    justify-content: center;
    border-radius: 12px;
    background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 55%, #6a5cff));
    color: #fff;
    font-size: 22px;
  }
  .brand h1 { margin: 0 0 4px; font-size: 18px; }
  .brand p { margin: 0; color: #8e95a8; font-size: 12px; line-height: 1.5; max-width: 620px; }
  .top-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .status { color: #8e95a8; font-size: 12px; }
  .status.ok { color: #7bd88f; }
  .status.err { color: #ff7b7b; }
  .btn {
    display: inline-flex;
    height: 32px;
    align-items: center;
    padding: 0 14px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 999px;
    background: transparent;
    color: #c9cddb;
    font-size: 12px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
    transition: border-color 0.15s, color 0.15s, background 0.15s;
  }
  .btn:hover { border-color: rgba(255, 255, 255, 0.3); color: #fff; }

  main {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 400px;
    gap: 20px;
    max-width: 1240px;
    margin: 0 auto;
    padding: 22px 26px 60px;
    align-items: start;
  }
  @media (max-width: 960px) {
    main { grid-template-columns: minmax(0, 1fr); }
    .side { position: static; }
  }

  .controls { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
  .controls-inner { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
  .controls-inner[hidden] { display: none; }
  .mode-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .mode-bar .seg button { height: 32px; padding: 0 16px; }
  .group.advanced { display: flex; flex-direction: column; gap: 10px; }
  .group.advanced[hidden] { display: none; }
  .adv-desc { margin: 0; color: #8e95a8; font-size: 12px; line-height: 1.6; }
  .adv-hint { margin: 0; color: #6f778c; font-size: 11px; line-height: 1.7; }
  .adv-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
  .adv-doc {
    border-top: 1px solid rgba(255, 255, 255, 0.07);
    padding-top: 10px;
    color: #8e95a8;
    font-size: 12px;
    line-height: 1.75;
  }
  .adv-doc summary {
    cursor: pointer;
    color: #c9cddb;
    font-size: 12px;
    font-weight: 700;
    user-select: none;
  }
  .adv-doc summary:hover { color: #fff; }
  .adv-doc h3 {
    margin: 14px 0 6px;
    color: #aab1c4;
    font-size: 12px;
    font-weight: 700;
  }
  .adv-doc p { margin: 6px 0; }
  .adv-doc ul { margin: 6px 0; padding-left: 18px; }
  .adv-doc li { margin: 3px 0; }
  .adv-doc code {
    padding: 1px 5px;
    border-radius: 5px;
    background: #0f1117;
    color: #dfe3ee;
    font-family: "JetBrains Mono", Consolas, "Courier New", monospace;
    font-size: 11px;
  }
  .adv-doc pre {
    margin: 8px 0;
    padding: 10px 12px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    background: #0f1117;
    color: #dfe3ee;
    font-family: "JetBrains Mono", Consolas, "Courier New", monospace;
    font-size: 11px;
    line-height: 1.6;
    overflow-x: auto;
  }
  #css-editor { min-height: 460px; }
  .group {
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 16px;
    background: #161a24;
    padding: 14px 18px;
  }
  .group h2 {
    margin: 0 0 8px;
    color: #aab1c4;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.6px;
  }
  .field {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 9px 0;
    border-top: 1px solid rgba(255, 255, 255, 0.05);
  }
  .field[hidden] { display: none; }
  .field.stack {
    flex-direction: column;
    align-items: stretch;
  }
  .field.stack .field-control { width: 100%; }
  textarea.css-editor {
    width: 100%;
    min-height: 150px;
    padding: 10px 12px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 10px;
    background: #0f1117;
    color: #dfe3ee;
    font-family: "JetBrains Mono", Consolas, "Courier New", monospace;
    font-size: 12px;
    line-height: 1.6;
    resize: vertical;
    outline: none;
    tab-size: 2;
  }
  textarea.css-editor:focus { border-color: color-mix(in srgb, var(--accent) 45%, transparent); }
  textarea.css-editor::placeholder { color: #5b6275; }
  .group h2 + .field { border-top: none; }
  .field-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .field-copy strong { font-size: 13px; font-weight: 600; }
  .field-copy small { color: #8e95a8; font-size: 11px; line-height: 1.5; }
  .field-control { display: flex; align-items: center; gap: 8px; }

  .seg { display: flex; flex-wrap: wrap; gap: 6px; }
  .seg button {
    height: 28px;
    padding: 0 12px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 999px;
    background: transparent;
    color: #9aa1b4;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: border-color 0.15s, color 0.15s, background 0.15s;
  }
  .seg button:hover { border-color: rgba(255, 255, 255, 0.3); color: #fff; }
  .seg button.active {
    border-color: color-mix(in srgb, var(--accent) 50%, transparent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: color-mix(in srgb, var(--accent) 70%, #fff);
  }

  .presets { display: flex; flex-wrap: wrap; gap: 8px; }
  .preset-btn {
    height: 32px;
    padding: 0 14px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 999px;
    background: #1d2230;
    color: #c9cddb;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: border-color 0.15s, color 0.15s, background 0.15s;
  }
  .preset-btn:hover { border-color: rgba(255, 255, 255, 0.32); color: #fff; }
  .preset-btn.active {
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    color: color-mix(in srgb, var(--accent) 70%, #fff);
  }
  .preset-chip {
    display: inline-flex;
    align-items: center;
    height: 32px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 999px;
    background: #1d2230;
    overflow: hidden;
    transition: border-color 0.15s, background 0.15s;
  }
  .preset-chip:hover { border-color: rgba(255, 255, 255, 0.32); }
  .preset-chip.active {
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    background: color-mix(in srgb, var(--accent) 16%, transparent);
  }
  .preset-chip .preset-btn {
    height: 100%;
    padding: 0 6px 0 14px;
    border: none;
    border-radius: 0;
    background: transparent;
    color: #c9cddb;
  }
  .preset-chip .preset-btn:hover { color: #fff; }
  .preset-chip .preset-btn.active {
    border: none;
    background: transparent;
    color: color-mix(in srgb, var(--accent) 70%, #fff);
  }
  .preset-del {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    margin: 0 5px 0 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: #8e95a8;
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
    transition: background 0.15s, color 0.15s;
  }
  .preset-del:hover { background: rgba(255, 123, 123, 0.2); color: #ff7b7b; }
  .preset-panel { margin-top: 14px; }
  .preset-panel[hidden] { display: none; }
  .preset-save { display: flex; gap: 8px; margin-top: 12px; }
  .preset-save input {
    flex: 1;
    min-width: 0;
    height: 32px;
    padding: 0 12px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 999px;
    background: #0f1117;
    color: #e7e9f2;
    font-size: 12px;
    outline: none;
  }
  .preset-save input:focus { border-color: color-mix(in srgb, var(--accent) 45%, transparent); }
  .preset-save input::placeholder { color: #5b6275; }

  .range-control { display: flex; align-items: center; gap: 10px; }
  input[type="range"] {
    width: 160px;
    accent-color: var(--accent);
    cursor: pointer;
  }
  .stepper { display: flex; align-items: center; gap: 4px; }
  .step-btn {
    display: inline-flex;
    width: 24px;
    height: 26px;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 8px;
    background: #1d2230;
    color: #c9cddb;
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
    user-select: none;
    transition: border-color 0.15s, color 0.15s, background 0.15s;
  }
  .step-btn:hover { border-color: rgba(255, 255, 255, 0.32); color: #fff; }
  .step-btn:active { background: color-mix(in srgb, var(--accent) 20%, #1d2230); }
  .num-input {
    width: 58px;
    height: 26px;
    padding: 0 6px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 8px;
    background: #0f1117;
    color: #e7e9f2;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    text-align: center;
    outline: none;
    -moz-appearance: textfield;
  }
  .num-input::-webkit-outer-spin-button,
  .num-input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
  .num-input:focus { border-color: color-mix(in srgb, var(--accent) 45%, transparent); }
  input[type="color"] {
    width: 44px;
    height: 30px;
    padding: 0;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 8px;
    background: transparent;
    cursor: pointer;
  }
  input[type="color"]:disabled { opacity: 0.4; cursor: default; }

  .switch { position: relative; display: inline-flex; align-items: center; cursor: pointer; }
  .switch input { position: absolute; width: 1px; height: 1px; opacity: 0; }
  .switch .track {
    display: block;
    width: 38px;
    height: 22px;
    border-radius: 999px;
    background: #3a4052;
    transition: background 0.15s;
  }
  .switch .track::after {
    content: '';
    position: absolute;
    left: 3px;
    top: 3px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #fff;
    transition: transform 0.15s;
  }
  .switch input:checked + .track { background: var(--accent); }
  .switch input:checked + .track::after { transform: translateX(16px); }

  .side { position: sticky; top: 20px; }
  .preview-card {
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 16px;
    background: #161a24;
    padding: 14px;
  }
  .preview-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 10px;
  }
  .preview-head strong { font-size: 13px; }
  .preview {
    height: 300px;
    border-radius: 12px;
    overflow: hidden;
    border: 1px solid rgba(255, 255, 255, 0.08);
  }
  .preview iframe { display: block; width: 100%; height: 100%; border: 0; background: transparent; }
  .bg-dark { background: linear-gradient(135deg, #1b2233, #0b0e16 60%, #2a1b2e); }
  .bg-light { background: linear-gradient(135deg, #f4f6fb, #dfe5f0); }
  .bg-green { background: #00b140; }
  .hint { margin: 10px 2px 0; color: #8e95a8; font-size: 11px; line-height: 1.6; }
</style>
</head>
<body>
<header class="top">
  <div class="brand">
    <div class="logo">&#9834;</div>
    <div>
      <h1>Sakura Music 叠加层</h1>
      <p>调整布局、配色、字体与显示内容，右侧实时预览；改动自动保存，OBS 里的叠加页面会同步更新，无需重新加载。</p>
    </div>
  </div>
  <div class="top-actions">
    <span id="status" class="status">加载中…</span>
    <a class="btn" href="/overlay" target="_blank" rel="noreferrer">打开叠加页面</a>
    <button id="reset" class="btn" type="button">恢复默认</button>
  </div>
</header>
<main>
  <section class="controls">
    <div class="mode-bar">
      <div class="seg" id="mode-switch">
        <button type="button" data-mode="simple" class="active">简单模式</button>
        <button type="button" data-mode="advanced">高级模式 · 纯 CSS</button>
      </div>
    </div>
    <div id="simple-controls" class="controls-inner"></div>
    <div id="advanced-controls" class="group advanced" hidden>
      <h2>高级模式 · 纯 CSS</h2>
      <p class="adv-desc">
        选到高级模式时基础样式表整体停用，页面只应用这里写的 CSS（完全从零开始）：简单模式里的表单设置全部不生效，两边的 CSS 也各自独立保存。下面默认填入了一份基础模板作为起点，可以随意修改或全部删空。
      </p>
      <textarea
        id="css-editor"
        class="css-editor"
        spellcheck="false"
        maxlength="16384"
        placeholder="/* 这里是纯手写 CSS，例如： */&#10;body { display: flex; align-items: flex-end; justify-content: center; height: 100%; margin: 0; }&#10;.card { display: flex; gap: 12px; padding: 12px; background: rgba(0, 0, 0, 0.6); color: #fff; border-radius: 14px; }"
      ></textarea>
      <div class="adv-actions">
        <button id="advanced-fill-template" class="btn" type="button">填入默认模板</button>
        <span class="adv-hint">清空后页面就是无样式 HTML，由你的 CSS 全权接管。</span>
      </div>
      <p class="adv-hint">
        页面结构：body &gt; .card &gt; .cover-wrap(img + .cover-fallback) + .meta &gt; .lines(.title, .sep, .artist) + .progress(.bar-track &gt; .bar, .times)；
        播放中时 body 会带 playing 类；进度由脚本写入 .bar 的 width；封面加载失败时 img 隐藏、.cover-fallback 显示。
        播放器会实时写入 --theme（当前主题主色），模板里的 --accent 默认取 var(--theme)，也可改成固定颜色。
      </p>
      <details class="adv-doc">
        <summary>完整文档：这是什么、怎么用、每个元素对应什么内容</summary>
        <h3>这是什么</h3>
        <p>
          高级模式是一块纯 CSS 编辑器。选到高级模式后，叠加页的内置样式表整体停用，简单模式里的布局、配色、显示内容等表单设置也全部不生效，页面只应用这里写的 CSS——也就是从零开始完全由你的样式决定长什么样。两边的 CSS 各自保存、互不影响，切回简单模式即恢复表单效果。
        </p>
        <h3>怎么用</h3>
        <ul>
          <li>编辑器里默认填入了一份完整可运行的基础模板（卡片布局 + 封面 + 歌名 + 进度条），可以直接改，也可以全部删空从零写。</li>
          <li>修改会自动保存，右侧实时预览和 OBS 里的叠加页面立即同步，无需刷新。</li>
          <li>右侧「高级模式预设」里是内置的完整 CSS 示例，点击即可整套套用；也可以点「保存当前」把自己的 CSS 存成预设，点预设旁的 × 删除。</li>
          <li>点「填入默认模板」可以把编辑器重置回默认的基础模板；清空后不会自动回填，页面会变成无样式 HTML。</li>
          <li>只能写 CSS：不支持 HTML、JavaScript，也不能用 <code>@import</code> 或外链资源（页面的 CSP 会拦截外部请求）；内容最长 16384 字符。</li>
        </ul>
        <h3>页面结构与元素说明</h3>
        <pre>body（播放中带 playing 类）
└─ #card.card（卡片根节点，没有歌曲时带 hidden）
   ├─ .cover-wrap（封面容器）
   │  ├─ img#cover（封面图，加载成功后去掉 hidden）
   │  └─ #cover-fallback.cover-fallback（无封面 / 加载失败时显示，内容为 ♪）
   └─ .meta（文字与进度容器）
      ├─ .lines（歌名区域）
      │  ├─ #title.title（歌名）
      │  ├─ #sep.sep（分隔符，高级模式下始终 hidden）
      │  └─ #artist.artist（歌手 · 专辑，无内容时带 hidden）
      └─ #progress.progress（进度容器，时长未知时仍显示，进度为 0）
         ├─ .bar-track（进度槽）
         │  └─ #bar.bar（进度填充，脚本每 250ms 写入 style.width 百分比）
         └─ #times.times（时间文本，格式如 0:42 / 4:00；时长未知时为 0:00 / 0:00）</pre>
        <ul>
          <li><code>body.playing</code>：正在播放时存在，暂停时移除，可用来做暂停样式（如封面停转）；想实现「暂停时隐藏」可写 <code>body:not(.playing) .card { display: none; }</code>。</li>
          <li><code>#card.card</code>：整张卡片，没有歌曲时带 <code>hidden</code> 属性。</li>
          <li><code>.cover-wrap</code>：封面区域；<code>img#cover</code> 是封面图，<code>.cover-fallback</code> 是占位音符。</li>
          <li><code>.meta</code>：文字与进度条的容器；<code>.lines</code> 内依次是歌名、分隔符、歌手/专辑。</li>
          <li><code>#title.title</code>：当前歌曲名（纯文本，脚本用 textContent 写入）。</li>
          <li><code>#artist.artist</code>：歌手与专辑，高级模式下固定为「歌手 · 专辑」，两者都没有时隐藏。</li>
          <li><code>#progress.progress</code>：进度区域；<code>.bar-track</code> 是底槽，<code>#bar.bar</code> 的宽度表示播放进度，<code>#times.times</code> 是时间文字（时长未加载时显示 <code>0:00 / 0:00</code>，进度为 0）。</li>
          <li>元素带 <code>hidden</code> 属性时浏览器默认隐藏；但如果你给该元素写了 <code>display</code>，会覆盖默认隐藏，需要自己补 <code>.xxx[hidden] { display: none; }</code>（默认模板里已包含）。</li>
        </ul>
        <h3>可用的 CSS 变量</h3>
        <ul>
          <li><code>--theme</code>：播放器实时写入的当前主题主色，直接 <code>var(--theme)</code> 即可跟随主题变色。</li>
          <li>其余变量（如 <code>--accent</code>、<code>--text</code>、<code>--bg</code>、<code>--radius</code>）都由你自己的 CSS 定义，默认模板里已给出示例。</li>
        </ul>
        <h3>简单示例</h3>
        <pre>/* 居中大标题、隐藏封面与进度条 */
body { display: flex; align-items: center; justify-content: center; height: 100%; margin: 0; }
.cover-wrap, .progress { display: none; }
.title { font-size: 32px; font-weight: 800; color: #fff; text-shadow: 0 2px 8px rgba(0, 0, 0, 0.6); }
.artist { font-size: 16px; color: var(--theme); }</pre>
      </details>
    </div>
  </section>
  <aside class="side">
    <div class="preview-card">
      <div class="preview-head">
        <strong>实时预览</strong>
        <div class="seg" id="preview-bgs">
          <button type="button" data-bg="dark" class="active">深色</button>
          <button type="button" data-bg="light">浅色</button>
          <button type="button" data-bg="green">绿幕</button>
        </div>
      </div>
      <div id="preview" class="preview bg-dark">
        <iframe id="frame" src="/overlay?preview=1" title="叠加层预览"></iframe>
      </div>
      <p class="hint">预览即 OBS 浏览器源里的画面，实际叠加时背景透明。没有播放歌曲时会显示示例数据。</p>
    </div>
    <div id="simple-presets" class="group preset-panel">
      <h2>简单模式预设</h2>
      <div id="simple-preset-list" class="presets"></div>
      <div class="preset-save">
        <input id="simple-preset-name" maxlength="24" placeholder="给当前样式起个名字" />
        <button id="simple-preset-add" class="btn" type="button">保存当前</button>
      </div>
    </div>
    <div id="advanced-presets" class="group preset-panel" hidden>
      <h2>高级模式预设</h2>
      <div id="advanced-preset-list" class="presets"></div>
      <div class="preset-save">
        <input id="advanced-preset-name" maxlength="24" placeholder="给当前 CSS 起个名字" />
        <button id="advanced-preset-add" class="btn" type="button">保存当前</button>
      </div>
    </div>
  </aside>
</main>
<script>
(function () {
  var SCHEMA = [
    {
      group: '布局与位置',
      items: [
        { key: 'layout', type: 'seg', label: '排列方向', options: [['row', '横向'], ['column', '竖向']] },
        {
          key: 'position',
          type: 'seg',
          label: '屏幕位置',
          options: [
            ['bottom-left', '左下'],
            ['bottom-center', '底部居中'],
            ['bottom-right', '右下'],
            ['top-left', '左上'],
            ['top-center', '顶部居中'],
            ['top-right', '右上'],
            ['center', '居中']
          ]
        },
        {
          key: 'offsetX',
          type: 'range',
          label: '水平偏移',
          desc: '在所选位置基础上左右微调，负值向左、正值向右（px）',
          min: -500,
          max: 500,
          step: 1
        },
        {
          key: 'offsetY',
          type: 'range',
          label: '垂直偏移',
          desc: '在所选位置基础上上下微调，负值向上、正值向下（px）',
          min: -500,
          max: 500,
          step: 1
        },
        { key: 'fullWidth', type: 'switch', label: '通栏宽度', desc: '卡片撑满浏览器源宽度，适合底部字幕条' },
        {
          key: 'textLayout',
          type: 'seg',
          label: '文字排版',
          desc: '分行：歌名在上、歌手/专辑在下；同排：歌名 · 歌手 · 专辑一行',
          options: [['stack', '分行'], ['inline', '同排']]
        },
        {
          key: 'textSeparator',
          type: 'seg',
          label: '分隔符',
          desc: '歌手与专辑之间、同排时歌名与歌手之间的分隔符',
          options: [
            ['dot', '·'],
            ['dash', '-'],
            ['slash', '/'],
            ['bar', '|'],
            ['space', '空格'],
            ['none', '无']
          ],
          dependsOn: function (c) { return c.showArtist || c.showAlbum; }
        },
        {
          key: 'textGap',
          type: 'range',
          label: '同排间距',
          min: 0,
          max: 40,
          step: 1,
          dependsOn: function (c) { return c.textLayout === 'inline'; }
        }
      ]
    },
    {
      group: '尺寸与字体',
      items: [
        { key: 'scale', type: 'range', label: '整体缩放', min: 0.6, max: 2, step: 0.05 },
        {
          key: 'coverSize',
          type: 'range',
          label: '封面尺寸',
          min: 40,
          max: 200,
          step: 1,
          dependsOn: function (c) { return c.showCover; }
        },
        { key: 'titleSize', type: 'range', label: '歌名字号', min: 14, max: 48, step: 1 },
        {
          key: 'artistSize',
          type: 'range',
          label: '歌手字号',
          min: 10,
          max: 32,
          step: 1,
          dependsOn: function (c) { return c.showArtist || c.showAlbum; }
        },
        {
          key: 'font',
          type: 'seg',
          label: '字体',
          options: [['system', '系统'], ['serif', '衬线'], ['mono', '等宽'], ['rounded', '圆润']]
        }
      ]
    },
    {
      group: '配色与背景',
      items: [
        { key: 'followTheme', type: 'switch', label: '主色跟随主题', desc: '开启后进度条使用播放器当前主题主色' },
        { key: 'accent', type: 'color', label: '主色（进度条）' },
        { key: 'textColor', type: 'color', label: '文字颜色' },
        {
          key: 'bgColor',
          type: 'color',
          label: '卡片背景色',
          dependsOn: function (c) { return c.bgOpacity > 0; }
        },
        { key: 'bgOpacity', type: 'range', label: '背景不透明度', min: 0, max: 1, step: 0.01 },
        { key: 'blur', type: 'range', label: '毛玻璃模糊', min: 0, max: 40, step: 1 },
        { key: 'radius', type: 'range', label: '圆角', min: 0, max: 40, step: 1 }
      ]
    },
    {
      group: '边框与效果',
      items: [
        { key: 'border', type: 'switch', label: '卡片边框' },
        { key: 'shadow', type: 'switch', label: '卡片阴影' },
        {
          key: 'textShadow',
          type: 'seg',
          label: '文字效果',
          desc: '深色背景适合「阴影」，白色 / 浅色背景建议用「描边」',
          options: [['none', '无'], ['soft', '阴影'], ['strong', '描边']]
        },
        {
          key: 'animation',
          type: 'seg',
          label: '切换动画',
          desc: '切歌、显示与隐藏时的出入场效果（切歌先按旧内容退场，再换新内容入场）',
          options: [
            ['float', '浮入'],
            ['fade', '淡入淡出'],
            ['slide', '滑动'],
            ['zoom', '缩放'],
            ['bounce', '弹跳'],
            ['swing', '摇摆'],
            ['rotate', '旋转'],
            ['blur', '模糊'],
            ['flip', '翻转'],
            ['none', '无']
          ]
        },
        {
          key: 'animationDirection',
          type: 'seg',
          label: '动作方向',
          desc: '从哪一侧进出：入场从该侧进入，离场回到该侧；仅浮入 / 滑动 / 弹跳 / 翻转生效',
          options: [
            ['left', '左边'],
            ['right', '右边'],
            ['top', '上面'],
            ['bottom', '下面']
          ],
          dependsOn: function (c) {
            return (
              c.animation === 'float' ||
              c.animation === 'slide' ||
              c.animation === 'bounce' ||
              c.animation === 'flip'
            );
          }
        }
      ]
    },
    {
      group: '显示内容',
      items: [
        { key: 'showCover', type: 'switch', label: '显示封面' },
        {
          key: 'coverRound',
          type: 'switch',
          label: '圆形封面',
          dependsOn: function (c) { return c.showCover; }
        },
        {
          key: 'spinCover',
          type: 'switch',
          label: '封面旋转',
          desc: '暂停时自动停转',
          dependsOn: function (c) { return c.showCover; }
        },
        { key: 'showArtist', type: 'switch', label: '显示歌手' },
        { key: 'showAlbum', type: 'switch', label: '显示专辑' },
        { key: 'showProgress', type: 'switch', label: '显示进度条' },
        {
          key: 'showTimes',
          type: 'switch',
          label: '显示时间',
          dependsOn: function (c) { return c.showProgress; }
        },
        {
          key: 'hideOnPause',
          type: 'switch',
          label: '暂停时自动隐藏',
          desc: '暂停播放时隐藏整张卡片，继续播放后重新显示'
        }
      ]
    },
    {
      group: '追加 CSS',
      items: [
        {
          key: 'customCss',
          type: 'textarea',
          label: '追加 CSS',
          maxLength: 8192,
          desc: '在默认样式之后追加自定义 CSS；想直接手写完整 CSS 可切到上方「高级模式」。清空即可恢复。',
          placeholder: '/* 例如：给卡片加发光边框 */\\n.card { box-shadow: 0 0 28px var(--accent); }'
        }
      ]
    }
  ];

  var config = null;
  var meta = null;
  var saveTimer = null;
  /** 播放器当前主题主色（SSE state 推送），关闭「跟随主题」时以它为起点。 */
  var currentThemeColor = '#5b8cff';
  var statusEl = document.getElementById('status');
  /** 控件行索引：key → 行元素，用于按依赖关系显隐。 */
  var fieldByKey = {};
  /** 滑条项索引：key → schema item，用于数值微调时做范围与步进收敛。 */
  var rangeItems = {};

  function stepDecimals(step) {
    var text = String(step);
    var dot = text.indexOf('.');
    return dot === -1 ? 0 : text.length - dot - 1;
  }

  /** 把输入的数字收敛到滑条的 min/max 与 step 上；非法值返回 null。 */
  function normalizeNumber(key, value) {
    var item = rangeItems[key];
    if (!item) return null;
    var num = Number(value);
    if (!Number.isFinite(num)) return null;
    var clamped = Math.min(item.max, Math.max(item.min, num));
    var step = item.step || 1;
    var stepped = Math.round(clamped / step) * step;
    return Number(stepped.toFixed(stepDecimals(step)));
  }

  /** 统一写入滑条与数字框（数字框正在输入时不打断用户光标）。 */
  function setRangeValue(key, value, writeNumber) {
    config[key] = value;
    var slider = document.querySelector('input[type="range"][data-key="' + key + '"]');
    if (slider) slider.value = String(value);
    var num = document.querySelector('.num-input[data-for="' + key + '"]');
    if (num && (writeNumber || document.activeElement !== num)) {
      num.value = String(value);
    }
    saveLive();
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function h(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function buildItem(item) {
    var field = h('div', 'field');
    var copy = h('div', 'field-copy');
    copy.appendChild(h('strong', '', item.label));
    if (item.desc) copy.appendChild(h('small', '', item.desc));
    field.appendChild(copy);

    var control = h('div', 'field-control');
    if (item.type === 'seg') {
      var seg = h('div', 'seg');
      item.options.forEach(function (option) {
        var btn = h('button', '', option[1]);
        btn.type = 'button';
        btn.dataset.key = item.key;
        btn.dataset.value = option[0];
        btn.dataset.control = 'seg';
        seg.appendChild(btn);
      });
      control.appendChild(seg);
    } else if (item.type === 'switch') {
      var label = h('label', 'switch');
      var input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.key = item.key;
      label.appendChild(input);
      label.appendChild(h('span', 'track'));
      control.appendChild(label);
    } else if (item.type === 'range') {
      rangeItems[item.key] = item;
      var rangeWrap = h('div', 'range-control');
      var range = document.createElement('input');
      range.type = 'range';
      range.min = String(item.min);
      range.max = String(item.max);
      range.step = String(item.step);
      range.dataset.key = item.key;
      var stepper = h('div', 'stepper');
      var minus = h('button', 'step-btn', '−');
      minus.type = 'button';
      minus.dataset.for = item.key;
      minus.dataset.step = String(-item.step);
      minus.title = '减小';
      var num = document.createElement('input');
      num.type = 'number';
      num.className = 'num-input';
      num.min = String(item.min);
      num.max = String(item.max);
      num.step = String(item.step);
      num.dataset.for = item.key;
      var plus = h('button', 'step-btn', '+');
      plus.type = 'button';
      plus.dataset.for = item.key;
      plus.dataset.step = String(item.step);
      plus.title = '增大';
      stepper.appendChild(minus);
      stepper.appendChild(num);
      stepper.appendChild(plus);
      rangeWrap.appendChild(range);
      rangeWrap.appendChild(stepper);
      control.appendChild(rangeWrap);
    } else if (item.type === 'color') {
      var color = document.createElement('input');
      color.type = 'color';
      color.dataset.key = item.key;
      control.appendChild(color);
    } else if (item.type === 'textarea') {
      field.classList.add('stack');
      var textarea = document.createElement('textarea');
      textarea.className = 'css-editor';
      textarea.spellcheck = false;
      textarea.dataset.key = item.key;
      if (item.placeholder) textarea.placeholder = item.placeholder;
      if (item.maxLength) textarea.maxLength = item.maxLength;
      control.appendChild(textarea);
    }
    field.appendChild(control);
    fieldByKey[item.key] = field;
    return field;
  }

  /** 按依赖关系显隐：主开关关掉后，其下属的细项直接藏起来，避免误改。 */
  function updateVisibility() {
    SCHEMA.forEach(function (section) {
      section.items.forEach(function (item) {
        if (!item.dependsOn) return;
        var field = fieldByKey[item.key];
        if (!field) return;
        field.hidden = !item.dependsOn(config);
      });
    });
  }

  function buildControls() {
    var container = document.getElementById('simple-controls');

    SCHEMA.forEach(function (section) {
      var group = h('div', 'group');
      group.appendChild(h('h2', '', section.group));
      section.items.forEach(function (item) {
        group.appendChild(buildItem(item));
      });
      container.appendChild(group);
    });
  }

  function bindControls() {
    document.querySelectorAll('[data-key]').forEach(function (input) {
      var key = input.dataset.key;
      if (input.dataset.control === 'seg') {
        input.addEventListener('click', function () {
          config[key] = input.dataset.value;
          sync();
          save();
        });
        return;
      }
      if (input.tagName === 'TEXTAREA') {
        input.addEventListener('input', function () {
          config[key] = input.value;
          save();
        });
        return;
      }
      if (input.type === 'checkbox') {
        input.addEventListener('change', function () {
          config[key] = input.checked;
          if (key === 'followTheme' && !input.checked) {
            // 关闭跟随后以当前显示的主题色作为起点，避免突然跳回之前保存的旧颜色。
            config.accent = currentThemeColor;
            var accentInput = document.querySelector('input[data-key="accent"]');
            if (accentInput) accentInput.value = currentThemeColor;
          }
          save();
        });
        return;
      }
      if (input.type === 'range') {
        input.addEventListener('input', function () {
          var next = normalizeNumber(key, Number(input.value));
          if (next === null) return;
          setRangeValue(key, next, false);
        });
        return;
      }
      if (input.type === 'color') {
        input.addEventListener('input', function () {
          config[key] = input.value;
          saveLive();
        });
      }
    });

    // 数字输入框：直接键入数值，输入过程中实时预览，失焦 / 回车时收敛到合法值。
    document.querySelectorAll('.num-input[data-for]').forEach(function (num) {
      var key = num.dataset.for;
      num.addEventListener('input', function () {
        if (num.value === '') return;
        var next = normalizeNumber(key, num.value);
        if (next === null) return;
        setRangeValue(key, next, false);
      });
      num.addEventListener('change', function () {
        var next = normalizeNumber(key, num.value);
        if (next === null) next = config[key];
        setRangeValue(key, next, true);
      });
      num.addEventListener('blur', function () {
        var next = normalizeNumber(key, num.value);
        if (next === null) next = config[key];
        setRangeValue(key, next, true);
      });
    });

    // 左右微调按钮：按滑条步进加减，可连续点击。
    document.querySelectorAll('.step-btn[data-for]').forEach(function (btn) {
      var key = btn.dataset.for;
      btn.addEventListener('click', function () {
        var delta = Number(btn.dataset.step) || 0;
        var base = typeof config[key] === 'number' ? config[key] : 0;
        var next = normalizeNumber(key, base + delta);
        if (next === null) return;
        setRangeValue(key, next, true);
      });
    });
  }

  /** 预设匹配时忽略两种模式的 CSS、当前模式与用户预设列表，不影响预设高亮。 */
  function presetComparable(value) {
    var copy = {};
    Object.keys(value).forEach(function (key) {
      if (
        key === 'customCss' ||
        key === 'advancedCss' ||
        key === 'cssMode' ||
        key === 'simplePresets' ||
        key === 'advancedPresets'
      ) {
        return;
      }
      copy[key] = value[key];
    });
    return JSON.stringify(copy);
  }

  /**
   * 套用简单模式预设。内置预设不带追加 CSS，套用时保留当前追加 CSS；
   * 用户预设保存了当时的追加 CSS，套用时一并还原。
   */
  function applySimplePreset(presetConfig, applyCustomCss) {
    var keep = {
      customCss: config.customCss || '',
      advancedCss: config.advancedCss || '',
      cssMode: config.cssMode || 'simple',
      simplePresets: config.simplePresets || [],
      advancedPresets: config.advancedPresets || []
    };
    config = clone(presetConfig);
    config.customCss = applyCustomCss ? presetConfig.customCss || '' : keep.customCss;
    config.advancedCss = keep.advancedCss;
    config.cssMode = keep.cssMode;
    config.simplePresets = keep.simplePresets;
    config.advancedPresets = keep.advancedPresets;
    sync();
    save();
  }

  function applyAdvancedPreset(css) {
    config.advancedCss = css || '';
    sync();
    save();
  }

  function makePresetButton(label, formKey, cssValue, onClick) {
    var btn = h('button', 'preset-btn', label);
    btn.type = 'button';
    if (formKey !== null) btn.dataset.presetForm = formKey;
    if (cssValue !== null) btn.dataset.presetCss = cssValue;
    btn.addEventListener('click', onClick);
    return btn;
  }

  /** 重建实时预览下方的预设列表（简单模式 / 高级模式分开渲染）。 */
  function renderPresets() {
    if (!config || !meta) return;
    var simpleList = document.getElementById('simple-preset-list');
    simpleList.innerHTML = '';
    (meta.presets || []).forEach(function (preset) {
      simpleList.appendChild(
        makePresetButton(preset.label, presetComparable(preset.config), null, function () {
          applySimplePreset(preset.config, false);
        })
      );
    });
    (config.simplePresets || []).forEach(function (preset) {
      var chip = h('span', 'preset-chip');
      var userBtn = makePresetButton(
        preset.label,
        presetComparable(preset.config),
        null,
        function () {
          applySimplePreset(preset.config, true);
        }
      );
      userBtn.dataset.presetUserCss = preset.config.customCss || '';
      chip.appendChild(userBtn);
      var del = h('button', 'preset-del', '×');
      del.type = 'button';
      del.title = '删除预设';
      del.addEventListener('click', function () {
        config.simplePresets = (config.simplePresets || []).filter(function (item) {
          return item.id !== preset.id;
        });
        renderPresets();
        save();
      });
      chip.appendChild(del);
      simpleList.appendChild(chip);
    });

    var advList = document.getElementById('advanced-preset-list');
    advList.innerHTML = '';
    (meta.advancedPresets || []).forEach(function (preset) {
      advList.appendChild(
        makePresetButton(preset.label, null, preset.css, function () {
          applyAdvancedPreset(preset.css);
        })
      );
    });
    (config.advancedPresets || []).forEach(function (preset) {
      var chip = h('span', 'preset-chip');
      chip.appendChild(
        makePresetButton(preset.label, null, preset.css, function () {
          applyAdvancedPreset(preset.css);
        })
      );
      var del = h('button', 'preset-del', '×');
      del.type = 'button';
      del.title = '删除预设';
      del.addEventListener('click', function () {
        config.advancedPresets = (config.advancedPresets || []).filter(function (item) {
          return item.id !== preset.id;
        });
        renderPresets();
        save();
      });
      chip.appendChild(del);
      advList.appendChild(chip);
    });
    updatePresetActive();
  }

  function updatePresetActive() {
    if (!config) return;
    var currentForm = presetComparable(config);
    var currentCustomCss = String(config.customCss || '');
    var currentCss = String(config.advancedCss || '').trim();
    document.querySelectorAll('#simple-preset-list [data-preset-form]').forEach(function (btn) {
      var matched = btn.dataset.presetForm === currentForm;
      // 用户预设额外比对追加 CSS；内置预设忽略追加 CSS。
      if (matched && btn.dataset.presetUserCss !== undefined) {
        matched = btn.dataset.presetUserCss === currentCustomCss;
      }
      btn.classList.toggle('active', matched);
      var chip = btn.parentElement;
      if (chip && chip.classList.contains('preset-chip')) {
        chip.classList.toggle('active', matched);
      }
    });
    document.querySelectorAll('#advanced-preset-list [data-preset-css]').forEach(function (btn) {
      var matched = currentCss !== '' && btn.dataset.presetCss.trim() === currentCss;
      btn.classList.toggle('active', matched);
      var chip = btn.parentElement;
      if (chip && chip.classList.contains('preset-chip')) {
        chip.classList.toggle('active', matched);
      }
    });
  }

  function sync() {
    document.querySelectorAll('[data-key]').forEach(function (input) {
      var key = input.dataset.key;
      var value = config[key];
      if (input.dataset.control === 'seg') {
        input.classList.toggle('active', String(value) === input.dataset.value);
      } else if (input.tagName === 'TEXTAREA') {
        input.value = String(value || '');
      } else if (input.type === 'checkbox') {
        input.checked = Boolean(value);
      } else if (input.type === 'range') {
        input.value = String(value);
        var num = document.querySelector('.num-input[data-for="' + key + '"]');
        if (num && document.activeElement !== num) num.value = String(value);
      } else if (input.type === 'color') {
        input.value = String(value);
        input.disabled = key === 'accent' && Boolean(config.followTheme);
      }
    });
    // 高级模式有独立的纯 CSS 内容，与简单模式的「追加 CSS」互不影响。
    var advEditor = document.getElementById('css-editor');
    if (advEditor) advEditor.value = String(config.advancedCss || '');
    updateVisibility();
    renderPresets();
  }

  var liveTimer = null;

  function postConfig() {
    fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config)
    })
      .then(function (res) {
        if (!res.ok) throw new Error('http ' + res.status);
        return res.json();
      })
      .then(function () {
        statusEl.textContent = '已保存';
        statusEl.className = 'status ok';
      })
      .catch(function () {
        statusEl.textContent = '保存失败，请确认客户端仍在运行';
        statusEl.className = 'status err';
      });
  }

  /** 只保留叠加页需要的字段，去掉预设列表，减小每次 postMessage 的克隆开销。 */
  function overlayPayload() {
    var copy = {};
    Object.keys(config).forEach(function (key) {
      if (key === 'simplePresets' || key === 'advancedPresets') return;
      copy[key] = config[key];
    });
    return copy;
  }

  var framePushPending = false;

  /** 直接通过 postMessage 把配置推给预览 iframe：不等网络往返，拖动滑块即时跟手。 */
  function pushConfigToFrame() {
    if (!config || framePushPending) return;
    framePushPending = true;
    requestAnimationFrame(function () {
      framePushPending = false;
      if (!config) return;
      var frame = document.getElementById('frame');
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage(
          { type: 'sakura-overlay-config', config: overlayPayload() },
          window.location.origin
        );
      }
    });
  }

  function refreshLocalUi() {
    pushConfigToFrame();
    updateVisibility();
    // 切换「主色跟随主题」后立即禁用/启用主色选择器，不用等下一次 sync。
    var accentInput = document.querySelector('input[data-key="accent"]');
    if (accentInput) accentInput.disabled = Boolean(config && config.followTheme);
    updatePresetActive();
    statusEl.textContent = '保存中…';
    statusEl.className = 'status';
  }

  /** 普通修改（点击、输入框、文本域）：防抖保存，避免输入过程中频繁写盘。 */
  function save() {
    refreshLocalUi();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      saveTimer = null;
      if (liveTimer) return;
      postConfig();
    }, 120);
  }

  /**
   * 拖动滑块 / 取色：用节流代替防抖，拖动过程中也能持续刷新预览和 OBS，
   * 不会出现「松手后等一下才跳过去」的延迟感。
   */
  function saveLive() {
    refreshLocalUi();
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (liveTimer) return;
    liveTimer = setTimeout(function () {
      liveTimer = null;
      postConfig();
    }, 60);
  }

  // 高级模式：独立的一份纯 CSS，与简单模式的表单/追加 CSS 完全隔离。
  var advEditorEl = document.getElementById('css-editor');
  advEditorEl.addEventListener('input', function () {
    if (!config) return;
    config.advancedCss = advEditorEl.value;
    save();
  });

  /** 模式切换只影响控件显示；真正决定叠加层用哪套的是配置里的 cssMode。 */
  function setMode(next) {
    var target = next === 'advanced' ? 'advanced' : 'simple';
    document.getElementById('simple-controls').hidden = target !== 'simple';
    document.getElementById('advanced-controls').hidden = target !== 'advanced';
    document.getElementById('simple-presets').hidden = target !== 'simple';
    document.getElementById('advanced-presets').hidden = target !== 'advanced';
    document.querySelectorAll('#mode-switch button').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.mode === target);
    });
    updatePresetActive();
  }
  document.getElementById('mode-switch').addEventListener('click', function (event) {
    var btn = event.target.closest('button[data-mode]');
    if (!btn || !config) return;
    var target = btn.dataset.mode === 'advanced' ? 'advanced' : 'simple';
    config.cssMode = target;
    setMode(target);
    save();
  });
  setMode('simple');

  function nextPresetId(prefix) {
    return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  document.getElementById('simple-preset-add').addEventListener('click', function () {
    if (!config) return;
    var input = document.getElementById('simple-preset-name');
    var label = (input.value || '').trim() || ('我的预设 ' + ((config.simplePresets || []).length + 1));
    var snapshot = clone(config);
    // 简单模式预设同时保存当前的追加 CSS（customCss 保留），其它模式的数据不带入。
    snapshot.advancedCss = '';
    snapshot.cssMode = 'simple';
    snapshot.simplePresets = [];
    snapshot.advancedPresets = [];
    config.simplePresets = (config.simplePresets || []).concat([
      { id: nextPresetId('simple'), label: label.slice(0, 24), config: snapshot }
    ]);
    input.value = '';
    renderPresets();
    save();
  });

  document.getElementById('advanced-fill-template').addEventListener('click', function () {
    if (!config || !meta) return;
    config.advancedCss = (meta.default && meta.default.advancedCss) || '';
    sync();
    save();
  });

  document.getElementById('advanced-preset-add').addEventListener('click', function () {
    if (!config) return;
    var css = config.advancedCss || '';
    if (!css.trim()) {
      statusEl.textContent = '当前 CSS 为空，无需保存';
      statusEl.className = 'status err';
      return;
    }
    var input = document.getElementById('advanced-preset-name');
    var label = (input.value || '').trim() || ('CSS 预设 ' + ((config.advancedPresets || []).length + 1));
    config.advancedPresets = (config.advancedPresets || []).concat([
      { id: nextPresetId('adv'), label: label.slice(0, 24), css: css }
    ]);
    input.value = '';
    renderPresets();
    save();
  });

  document.getElementById('reset').addEventListener('click', function () {
    if (!meta) return;
    // 恢复默认只重置外观，保留用户自己保存的预设，避免误删。
    var keepSimple = (config && config.simplePresets) || [];
    var keepAdvanced = (config && config.advancedPresets) || [];
    config = clone(meta.default);
    config.simplePresets = keepSimple;
    config.advancedPresets = keepAdvanced;
    sync();
    setMode(config.cssMode === 'advanced' ? 'advanced' : 'simple');
    save();
  });

  // 预览 iframe 每次加载完成都补发一次当前配置（处理首次加载与配置拉取的先后顺序）。
  document.getElementById('frame').addEventListener('load', pushConfigToFrame);

  document.getElementById('preview-bgs').addEventListener('click', function (event) {
    var btn = event.target.closest('button[data-bg]');
    if (!btn) return;
    document.querySelectorAll('#preview-bgs button').forEach(function (item) {
      item.classList.toggle('active', item === btn);
    });
    document.getElementById('preview').className = 'preview bg-' + btn.dataset.bg;
  });

  Promise.all([
    fetch('/api/meta').then(function (res) { return res.json(); }),
    fetch('/api/config').then(function (res) { return res.json(); })
  ])
    .then(function (results) {
      meta = results[0];
      config = results[1];
      buildControls();
      bindControls();
      sync();
      setMode(config.cssMode === 'advanced' ? 'advanced' : 'simple');
      pushConfigToFrame();
      statusEl.textContent = '已连接';
      statusEl.className = 'status ok';
    })
    .catch(function () {
      statusEl.textContent = '无法连接到客户端，请确认客户端仍在运行';
      statusEl.className = 'status err';
    });

  // 按钮 / 滑块 / 开关的主色跟随播放器当前主题色（与客户端界面保持一致）。
  var events = new EventSource('/events');
  events.addEventListener('state', function (event) {
    try {
      var snapshot = JSON.parse(event.data);
      var color = snapshot && snapshot.themeColor;
      if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) {
        currentThemeColor = color;
        document.documentElement.style.setProperty('--accent', color);
        // 跟随主题时，主色选择器也显示当前主题色（避免看起来像没生效）。
        if (config && config.followTheme) {
          var accentInput = document.querySelector('input[data-key="accent"]');
          if (accentInput) accentInput.value = color;
        }
      }
    } catch (error) {
      // 忽略脏数据
    }
  });
})();
</script>
</body>
</html>
`;
