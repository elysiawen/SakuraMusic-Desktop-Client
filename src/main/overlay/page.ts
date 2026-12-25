/**
 * OBS 叠加页面（纯静态 HTML + 内联样式/脚本）。
 *
 * 页面由主进程直接吐出，不依赖构建产物路径，dev / 打包后行为一致。
 * 所有文字都用 textContent 写入，避免歌曲名里的特殊字符造成注入。
 * 背景透明，方便直接叠在 OBS 画面上。
 *
 * 外观完全由 `OverlayConfig` 驱动：连接后先收到一帧 `config` 事件，
 * 之后在浏览器自定义页里的每次修改都会通过 SSE 实时推过来。
 */
export const OVERLAY_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Sakura Music Overlay</title>
<style id="base-style">
  :root {
    --accent: #5b8cff;
    --text: #ffffff;
    --bg: rgba(14, 17, 27, 0.62);
    --blur: 16px;
    --radius: 18px;
    --scale: 1;
    --title-size: 19px;
    --artist-size: 13px;
    --cover-size: 64px;
    --text-gap: 10px;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
    font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  body[data-font="serif"] { font-family: "Songti SC", "SimSun", Georgia, serif; }
  body[data-font="mono"] { font-family: "JetBrains Mono", Consolas, "Courier New", monospace; }
  body[data-font="rounded"] {
    font-family: "Yuanti SC", "YouYuan", "Microsoft YaHei UI", "Segoe UI", sans-serif;
  }

  body {
    display: flex;
    width: 100%;
    height: 100%;
    padding: 12px;
  }
  body.full-width { padding: 0; }
  body[data-position="bottom-center"] { align-items: flex-end; justify-content: center; }
  body[data-position="bottom-left"] { align-items: flex-end; justify-content: flex-start; }
  body[data-position="bottom-right"] { align-items: flex-end; justify-content: flex-end; }
  body[data-position="top-left"] { align-items: flex-start; justify-content: flex-start; }
  body[data-position="top-center"] { align-items: flex-start; justify-content: center; }
  body[data-position="top-right"] { align-items: flex-start; justify-content: flex-end; }
  body[data-position="center"] { align-items: center; justify-content: center; }

  /*
   * 动作方向：入场从该侧进入、离场回到该侧。
   * 只有浮入 / 滑动 / 弹跳 / 翻转会用到这几个变量，其余动画的轨迹是固定的。
   */
  body { --dir-x: 0px; --dir-y: 44px; }
  body[data-anim-dir="left"] { --dir-x: -48px; --dir-y: 0px; }
  body[data-anim-dir="right"] { --dir-x: 48px; --dir-y: 0px; }
  body[data-anim-dir="top"] { --dir-x: 0px; --dir-y: -44px; }
  body[data-anim-dir="bottom"] { --dir-x: 0px; --dir-y: 44px; }

  .card {
    position: relative;
    left: var(--offset-x, 0px);
    top: var(--offset-y, 0px);
    display: flex;
    align-items: center;
    gap: calc(14px * var(--scale));
    max-width: 100%;
    padding: calc(12px * var(--scale)) calc(18px * var(--scale)) calc(12px * var(--scale)) calc(12px * var(--scale));
    border-radius: var(--radius);
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: var(--bg);
    backdrop-filter: blur(var(--blur));
    -webkit-backdrop-filter: blur(var(--blur));
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.32);
    color: var(--text);
  }
  .card[hidden] { display: none; }
  body.no-cover .card { padding: calc(12px * var(--scale)) calc(18px * var(--scale)); }
  body.no-border .card { border-color: transparent; }
  body.no-shadow .card { box-shadow: none; }
  body[data-anim="none"] .card { animation: none; }
  /* 浮入：按方向轻轻浮入后停稳，不做持续漂浮。 */
  body[data-anim="float"] .card {
    animation: overlay-float-in 0.42s cubic-bezier(0.22, 0.9, 0.3, 1);
  }
  body[data-anim="fade"] .card { animation: overlay-fade-in 0.3s ease; }
  body[data-anim="slide"] .card { animation: overlay-slide-in 0.34s cubic-bezier(0.22, 0.8, 0.3, 1); }
  body[data-anim="zoom"] .card { animation: overlay-zoom-in 0.32s cubic-bezier(0.22, 0.8, 0.3, 1); }
  body[data-anim="bounce"] .card { animation: overlay-bounce-in 0.56s cubic-bezier(0.3, 0.9, 0.4, 1); }
  body[data-anim="swing"] .card {
    transform-origin: 50% 100%;
    animation: overlay-swing-in 0.46s cubic-bezier(0.22, 0.8, 0.3, 1);
  }
  body[data-anim="rotate"] .card { animation: overlay-rotate-in 0.44s cubic-bezier(0.22, 0.8, 0.3, 1); }
  body[data-anim="blur"] .card { animation: overlay-blur-in 0.32s ease; }
  /* 翻转按方向分轴：左右绕竖轴（rotateY），上下绕横轴（rotateX）。 */
  body[data-anim="flip"] {
    --flip-from: rotateX(-70deg);
    --flip-to: rotateX(70deg);
  }
  body[data-anim="flip"][data-anim-dir="left"] { --flip-from: rotateY(-70deg); --flip-to: rotateY(70deg); }
  body[data-anim="flip"][data-anim-dir="right"] { --flip-from: rotateY(70deg); --flip-to: rotateY(-70deg); }
  body[data-anim="flip"][data-anim-dir="top"] { --flip-from: rotateX(70deg); --flip-to: rotateX(-70deg); }
  body[data-anim="flip"][data-anim-dir="bottom"] { --flip-from: rotateX(-70deg); --flip-to: rotateX(70deg); }
  body[data-anim="flip"] .card { animation: overlay-flip-in 0.36s cubic-bezier(0.22, 0.8, 0.3, 1); }
  body.full-width .card { width: 100%; max-width: none; margin: 0; }
  body[data-layout="column"] .card {
    flex-direction: column;
    align-items: center;
    gap: calc(10px * var(--scale));
    padding: calc(16px * var(--scale)) calc(18px * var(--scale)) calc(14px * var(--scale));
    text-align: center;
  }

  .cover-wrap {
    position: relative;
    width: var(--cover-size);
    height: var(--cover-size);
    flex: none;
    border-radius: calc(12px * var(--scale));
    overflow: hidden;
    background: linear-gradient(135deg, #2b3145, #171b28);
  }
  body.no-cover .cover-wrap { display: none; }
  body.cover-round .cover-wrap {
    border-radius: 50%;
    border: 2px solid rgba(255, 255, 255, 0.22);
  }
  body.spin .cover-wrap { animation: overlay-spin 14s linear infinite; }
  body.spin:not(.playing) .cover-wrap { animation-play-state: paused; }
  body.spin .cover-wrap::after {
    content: '';
    position: absolute;
    left: 50%;
    top: 50%;
    width: calc(var(--cover-size) * 0.16);
    height: calc(var(--cover-size) * 0.16);
    margin: calc(var(--cover-size) * -0.08) 0 0 calc(var(--cover-size) * -0.08);
    border-radius: 50%;
    background: #14161f;
    box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.26);
  }
  .cover-wrap img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .cover-fallback {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: calc(var(--cover-size) * 0.45);
    color: rgba(255, 255, 255, 0.55);
  }
  .cover-fallback[hidden] { display: none; }

  .meta {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: calc(4px * var(--scale));
  }
  .lines {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: calc(4px * var(--scale));
  }
  body.full-width .meta { flex: 1; }
  body[data-layout="column"] .meta { align-items: center; width: 100%; }
  body[data-layout="column"] .lines { align-items: center; }

  /* 同排：歌名、分隔符、歌手/专辑排成一行，超长时各自省略。 */
  body[data-text-layout="inline"] .lines {
    flex-direction: row;
    align-items: baseline;
    gap: var(--text-gap);
  }
  body[data-text-layout="inline"] .title,
  body[data-text-layout="inline"] .artist {
    max-width: none;
    flex: 0 1 auto;
    min-width: 0;
  }
  .sep {
    flex: none;
    font-size: var(--artist-size);
    line-height: 1.3;
    opacity: 0.6;
  }
  .sep[hidden] { display: none; }

  .title {
    max-width: 560px;
    overflow: hidden;
    font-size: var(--title-size);
    font-weight: 700;
    line-height: 1.3;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .artist {
    max-width: 560px;
    overflow: hidden;
    font-size: var(--artist-size);
    line-height: 1.4;
    white-space: nowrap;
    text-overflow: ellipsis;
    opacity: 0.76;
  }
  .artist[hidden] { display: none; }
  body.full-width .title,
  body.full-width .artist { max-width: none; }
  body[data-layout="column"] .title,
  body[data-layout="column"] .artist { max-width: 320px; }
  /*
   * 阴影：轻微投影，适合深色 / 杂乱背景；
   * 描边：8 方向 1px 硬描边（贴纸风），白底上也清晰，不加模糊投影避免发灰。
   */
  body[data-text-shadow="soft"] .title,
  body[data-text-shadow="soft"] .artist,
  body[data-text-shadow="soft"] .sep,
  body[data-text-shadow="soft"] .times {
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.5), 0 1px 4px rgba(0, 0, 0, 0.32);
  }
  body[data-text-shadow="strong"] .title,
  body[data-text-shadow="strong"] .artist,
  body[data-text-shadow="strong"] .sep,
  body[data-text-shadow="strong"] .times {
    text-shadow:
      -1px -1px 0 rgba(0, 0, 0, 0.8),
      0 -1px 0 rgba(0, 0, 0, 0.8),
      1px -1px 0 rgba(0, 0, 0, 0.8),
      -1px 0 0 rgba(0, 0, 0, 0.8),
      1px 0 0 rgba(0, 0, 0, 0.8),
      -1px 1px 0 rgba(0, 0, 0, 0.8),
      0 1px 0 rgba(0, 0, 0, 0.8),
      1px 1px 0 rgba(0, 0, 0, 0.8);
  }

  .progress {
    display: flex;
    align-items: center;
    gap: calc(8px * var(--scale));
    margin-top: calc(2px * var(--scale));
  }
  .progress[hidden] { display: none; }
  body.no-progress .progress { display: none; }
  .bar-track {
    width: calc(200px * var(--scale));
    height: 4px;
    flex: 1;
    overflow: hidden;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.18);
  }
  body.full-width .bar-track { width: auto; }
  .bar {
    width: 0%;
    height: 100%;
    border-radius: inherit;
    background: var(--accent);
    transition: width 0.25s linear;
  }
  .times {
    color: inherit;
    font-size: calc(11px * var(--scale));
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    opacity: 0.62;
  }
  body.no-times .times { display: none; }

  .card.leaving {
    animation: overlay-fall 0.24s cubic-bezier(0.4, 0, 0.7, 0.2) forwards;
    pointer-events: none;
  }
  body[data-anim="float"] .card.leaving {
    animation: overlay-float-out 0.24s cubic-bezier(0.4, 0, 0.7, 0.2) forwards;
  }
  body[data-anim="fade"] .card.leaving { animation: overlay-fade-out 0.22s ease forwards; }
  body[data-anim="slide"] .card.leaving {
    animation: overlay-slide-out 0.24s cubic-bezier(0.4, 0, 0.7, 0.2) forwards;
  }
  body[data-anim="zoom"] .card.leaving {
    animation: overlay-zoom-out 0.22s cubic-bezier(0.4, 0, 0.7, 0.2) forwards;
  }
  body[data-anim="bounce"] .card.leaving {
    animation: overlay-bounce-out 0.24s cubic-bezier(0.4, 0, 0.7, 0.2) forwards;
  }
  body[data-anim="swing"] .card.leaving {
    animation: overlay-swing-out 0.24s cubic-bezier(0.4, 0, 0.7, 0.2) forwards;
  }
  body[data-anim="rotate"] .card.leaving {
    animation: overlay-rotate-out 0.24s cubic-bezier(0.4, 0, 0.7, 0.2) forwards;
  }
  body[data-anim="blur"] .card.leaving { animation: overlay-blur-out 0.24s ease forwards; }
  body[data-anim="flip"] .card.leaving {
    animation: overlay-flip-out 0.26s cubic-bezier(0.4, 0, 0.7, 0.2) forwards;
  }
  @keyframes overlay-fall {
    from { opacity: 1; transform: translateY(0); }
    to { opacity: 0; transform: translateY(8px); visibility: hidden; }
  }
  @keyframes overlay-fade-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @keyframes overlay-fade-out {
    from { opacity: 1; }
    to { opacity: 0; visibility: hidden; }
  }
  @keyframes overlay-slide-in {
    from { opacity: 0; transform: translate(var(--dir-x), var(--dir-y)); }
    to { opacity: 1; transform: translate(0, 0); }
  }
  @keyframes overlay-slide-out {
    from { opacity: 1; transform: translate(0, 0); }
    to { opacity: 0; transform: translate(var(--dir-x), var(--dir-y)); visibility: hidden; }
  }
  @keyframes overlay-zoom-in {
    from { opacity: 0; transform: scale(0.88); }
    to { opacity: 1; transform: scale(1); }
  }
  @keyframes overlay-zoom-out {
    from { opacity: 1; transform: scale(1); }
    to { opacity: 0; transform: scale(0.88); visibility: hidden; }
  }
  @keyframes overlay-blur-in {
    from { opacity: 0; filter: blur(10px); }
    to { opacity: 1; filter: blur(0); }
  }
  @keyframes overlay-blur-out {
    from { opacity: 1; filter: blur(0); }
    to { opacity: 0; filter: blur(10px); visibility: hidden; }
  }
  @keyframes overlay-flip-in {
    from { opacity: 0; transform: perspective(600px) var(--flip-from); }
    to { opacity: 1; transform: perspective(600px) rotateX(0deg); }
  }
  @keyframes overlay-flip-out {
    from { opacity: 1; transform: perspective(600px) rotateX(0deg); }
    to { opacity: 0; transform: perspective(600px) var(--flip-to); visibility: hidden; }
  }
  @keyframes overlay-float-in {
    0% { opacity: 0; transform: translate(calc(var(--dir-x) * 0.5), calc(var(--dir-y) * 0.5)) scale(0.95); }
    60% { opacity: 1; }
    100% { opacity: 1; transform: translate(0, 0) scale(1); }
  }
  @keyframes overlay-float-out {
    from { opacity: 1; transform: translate(0, 0); }
    to { opacity: 0; transform: translate(calc(var(--dir-x) * 0.5), calc(var(--dir-y) * 0.5)) scale(0.98); visibility: hidden; }
  }
  @keyframes overlay-bounce-in {
    0% { opacity: 0; transform: translate(calc(var(--dir-x) * 0.8), calc(var(--dir-y) * 0.8)) scale(0.94); }
    45% { opacity: 1; transform: translate(calc(var(--dir-x) * -0.14), calc(var(--dir-y) * -0.14)) scale(1.01); }
    68% { transform: translate(calc(var(--dir-x) * 0.09), calc(var(--dir-y) * 0.09)) scale(0.995); }
    84% { transform: translate(calc(var(--dir-x) * -0.045), calc(var(--dir-y) * -0.045)); }
    100% { opacity: 1; transform: translate(0, 0) scale(1); }
  }
  @keyframes overlay-bounce-out {
    from { opacity: 1; transform: translate(0, 0) scale(1); }
    35% { transform: translate(calc(var(--dir-x) * 0.14), calc(var(--dir-y) * 0.14)) scale(1.01); }
    to { opacity: 0; transform: translate(calc(var(--dir-x) * 0.62), calc(var(--dir-y) * 0.62)) scale(0.94); visibility: hidden; }
  }
  @keyframes overlay-swing-in {
    0% { opacity: 0; transform: translateY(10px) rotate(-9deg); }
    55% { opacity: 1; transform: translateY(0) rotate(4deg); }
    80% { transform: translateY(0) rotate(-1.5deg); }
    100% { opacity: 1; transform: translateY(0) rotate(0deg); }
  }
  @keyframes overlay-swing-out {
    from { opacity: 1; transform: rotate(0deg); }
    to { opacity: 0; transform: translateY(8px) rotate(8deg); visibility: hidden; }
  }
  @keyframes overlay-rotate-in {
    from { opacity: 0; transform: rotate(-140deg) scale(0.6); }
    to { opacity: 1; transform: rotate(0deg) scale(1); }
  }
  @keyframes overlay-rotate-out {
    from { opacity: 1; transform: rotate(0deg) scale(1); }
    to { opacity: 0; transform: rotate(120deg) scale(0.6); visibility: hidden; }
  }
  @keyframes overlay-spin {
    to { transform: rotate(360deg); }
  }
</style>
</head>
<body data-layout="row" data-position="bottom-center" data-font="system" data-text-shadow="none" data-text-layout="stack" data-anim="float" data-anim-dir="bottom">
  <div id="card" class="card" hidden>
    <div class="cover-wrap">
      <img id="cover" alt="" hidden />
      <div id="cover-fallback" class="cover-fallback">&#9834;</div>
    </div>
    <div class="meta">
      <div class="lines">
        <div id="title" class="title"></div>
        <span id="sep" class="sep" hidden></span>
        <div id="artist" class="artist"></div>
      </div>
      <div id="progress" class="progress" hidden>
        <div class="bar-track"><div id="bar" class="bar"></div></div>
        <span id="times" class="times">0:00 / 0:00</span>
      </div>
    </div>
  </div>
<script>
(function () {
  var card = document.getElementById('card');
  var coverEl = document.getElementById('cover');
  var fallbackEl = document.getElementById('cover-fallback');
  var titleEl = document.getElementById('title');
  var sepEl = document.getElementById('sep');
  var artistEl = document.getElementById('artist');
  var progressEl = document.getElementById('progress');
  var barEl = document.getElementById('bar');
  var timesEl = document.getElementById('times');

  // 简单模式的基础样式表；高级模式会整体停用它，只保留用户手写的 CSS。
  var baseStyleEl = document.getElementById('base-style');
  // 自定义 CSS：单独挂一个 style 节点，用 textContent 写入（不解析 HTML，安全）。
  var customStyleEl = document.createElement('style');
  document.head.appendChild(customStyleEl);

  var config = null;
  var state = null;
  var currentCover = '';
  var SEPARATORS = {
    dot: ' · ',
    dash: ' - ',
    slash: ' / ',
    bar: ' | ',
    space: ' ',
    none: ''
  };
  var SEPARATOR_CHARS = { dot: '·', dash: '-', slash: '/', bar: '|' };
  // 浏览器自定义页用 ?preview=1 嵌本页做预览：没有真实播放时给一份示例数据，
  // 否则预览区是空的，调样式时什么都看不到。
  var previewMode = new URLSearchParams(window.location.search).get('preview') === '1';
  // 被自定义页 iframe 嵌入时，配置由父页面用 postMessage 直接下发（拖动滑块即时跟手），
  // 不再走 SSE 的配置广播，避免旧广播把刚拖到的位置盖回去。
  var embeddedPreview = previewMode && window.parent && window.parent !== window;
  var gotLocalConfig = false;
  var demoState = {
    hasTrack: true,
    title: '夜に駆ける',
    artist: 'YOASOBI',
    album: 'THE BOOK',
    cover: null,
    playing: true,
    position: 42,
    duration: 240,
    sentAt: Date.now(),
    themeColor: '#5b8cff'
  };

  function displayState() {
    if (state && state.hasTrack) return state;
    return previewMode ? demoState : null;
  }

  function hexToRgba(hex, alpha) {
    var match = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!match) return 'rgba(14, 17, 27, ' + alpha + ')';
    var n = parseInt(match[1], 16);
    return 'rgba(' + ((n >> 16) & 255) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255) + ', ' + alpha + ')';
  }

  function applyConfig(next) {
    if (!next || typeof next !== 'object') return;
    config = next;
    var root = document.documentElement.style;
    var body = document.body;

    if (config.cssMode === 'advanced') {
      /*
       * 高级模式：基础样式表整体停用、表单设置全部不生效，
       * 页面回到无样式基线，只应用用户手写的 advancedCss（真正从零开始）。
       */
      baseStyleEl.disabled = true;
      root.removeProperty('--accent');
      root.removeProperty('--text');
      root.removeProperty('--bg');
      root.removeProperty('--blur');
      root.removeProperty('--radius');
      root.removeProperty('--scale');
      root.removeProperty('--title-size');
      root.removeProperty('--artist-size');
      root.removeProperty('--cover-size');
      root.removeProperty('--text-gap');
      root.removeProperty('--offset-x');
      root.removeProperty('--offset-y');
      body.dataset.layout = 'row';
      body.dataset.position = 'bottom-center';
      body.dataset.font = 'system';
      body.dataset.textLayout = 'stack';
      body.dataset.textShadow = 'none';
      body.dataset.anim = 'float';
      body.dataset.animDir = 'bottom';
      body.className = '';
      customStyleEl.textContent =
        typeof config.advancedCss === 'string' ? config.advancedCss : '';
      render();
      return;
    }

    baseStyleEl.disabled = false;
    root.setProperty('--text', config.textColor || '#ffffff');
    root.setProperty('--bg', hexToRgba(config.bgColor, Number(config.bgOpacity) || 0));
    root.setProperty('--blur', (Number(config.blur) || 0) + 'px');
    root.setProperty('--radius', (Number(config.radius) || 0) + 'px');
    var scale = Number(config.scale) || 1;
    root.setProperty('--scale', String(scale));
    root.setProperty('--title-size', (Number(config.titleSize) || 19) * scale + 'px');
    root.setProperty('--artist-size', (Number(config.artistSize) || 13) * scale + 'px');
    root.setProperty('--cover-size', (Number(config.coverSize) || 64) * scale + 'px');
    root.setProperty('--text-gap', (Number(config.textGap) || 0) * scale + 'px');
    root.setProperty('--offset-x', (Number(config.offsetX) || 0) + 'px');
    root.setProperty('--offset-y', (Number(config.offsetY) || 0) + 'px');

    body.dataset.layout = config.layout === 'column' ? 'column' : 'row';
    body.dataset.position = config.position || 'bottom-center';
    body.dataset.font = config.font || 'system';
    body.dataset.textLayout = config.textLayout === 'inline' ? 'inline' : 'stack';
    body.classList.toggle('full-width', Boolean(config.fullWidth));
    body.classList.toggle('no-cover', !config.showCover);
    body.classList.toggle('cover-round', Boolean(config.coverRound));
    body.classList.toggle('spin', Boolean(config.spinCover));
    body.classList.toggle('no-border', !config.border);
    body.classList.toggle('no-shadow', !config.shadow);
    body.dataset.textShadow =
      config.textShadow === 'soft' || config.textShadow === 'strong'
        ? config.textShadow
        : 'none';
    var prevAnim = body.dataset.anim;
    var prevDir = body.dataset.animDir;
    body.dataset.anim = config.animation || 'float';
    body.dataset.animDir = config.animationDirection || 'bottom';
    // 预览页改动画或方向时立刻重播一次入场动画，否则停在原地看不出新效果。
    if (
      previewMode &&
      !card.hidden &&
      (prevAnim !== body.dataset.anim || prevDir !== body.dataset.animDir)
    ) {
      // 先隐藏并强制一次布局刷新，紧接着 render() 重新显示才会重播入场动画。
      card.hidden = true;
      void card.offsetWidth;
    }
    body.classList.toggle('no-progress', !config.showProgress);
    body.classList.toggle('no-times', !config.showTimes);
    customStyleEl.textContent = typeof config.customCss === 'string' ? config.customCss : '';
    render();
  }

  function format(seconds) {
    var total = Math.max(0, Math.floor(seconds || 0));
    var m = Math.floor(total / 60);
    var s = total % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function currentPosition(snapshot) {
    if (!snapshot) return 0;
    var elapsed = snapshot.playing ? Math.max(0, (Date.now() - snapshot.sentAt) / 1000) : 0;
    var pos = snapshot.position + elapsed;
    if (snapshot.duration > 0) pos = Math.min(pos, snapshot.duration);
    return Math.max(0, pos);
  }

  function tick() {
    // 切歌退场动画期间保留上一首的进度，等换上新歌内容后再刷新。
    if (switching) return;
    var shown = displayState();
    if (!shown || shown.duration <= 0) {
      // 新歌时长还没加载出来：进度条保持在 0，避免整行突然消失再跳出来。
      barEl.style.width = '0%';
      timesEl.textContent = '0:00 / 0:00';
      return;
    }
    var pos = currentPosition(shown);
    var percent = Math.min(100, Math.max(0, (pos / shown.duration) * 100));
    barEl.style.width = percent.toFixed(2) + '%';
    timesEl.textContent = format(pos) + ' / ' + format(shown.duration);
  }

  function applyCover(url) {
    if (url === currentCover) return;
    currentCover = url;
    if (!url) {
      coverEl.hidden = true;
      coverEl.removeAttribute('src');
      fallbackEl.hidden = false;
      return;
    }
    coverEl.onload = function () {
      coverEl.hidden = false;
      fallbackEl.hidden = true;
    };
    coverEl.onerror = function () {
      coverEl.hidden = true;
      fallbackEl.hidden = false;
    };
    coverEl.src = '/cover?v=' + encodeURIComponent(url);
  }

  var leaveTimer = null;
  var LEAVE_MS = 260;
  var lastTrackKey = null;
  var switching = false;
  var switchTimer = null;
  var pendingShown = null;

  function trackKeyOf(snapshot) {
    return [
      snapshot.title || '',
      snapshot.artist || '',
      snapshot.album || '',
      snapshot.cover || ''
    ].join('\u0001');
  }

  /** 显示/隐藏卡片：隐藏时播放退场动画，动画结束后再真正 hidden。 */
  function setCardVisible(visible, instant) {
    if (visible) {
      if (leaveTimer) {
        clearTimeout(leaveTimer);
        leaveTimer = null;
      }
      card.classList.remove('leaving');
      if (card.hidden) card.hidden = false;
      return;
    }
    if (card.hidden || card.classList.contains('leaving')) return;
    if (instant) {
      card.hidden = true;
      card.classList.remove('leaving');
      return;
    }
    card.classList.add('leaving');
    leaveTimer = setTimeout(function () {
      leaveTimer = null;
      if (card.classList.contains('leaving')) {
        card.hidden = true;
        card.classList.remove('leaving');
      }
    }, LEAVE_MS);
  }

  /** 把一首歌的内容写进卡片 DOM（不负责显隐与动画）。 */
  function applyContent(shown, simple) {
    var themeColor = shown.themeColor || '#5b8cff';
    // --theme 在两种模式下都实时跟随播放器主题色，高级模式的 CSS 可以直接用 var(--theme)。
    document.documentElement.style.setProperty('--theme', themeColor);
    if (simple) {
      var accent = config && !config.followTheme ? config.accent || '#5b8cff' : themeColor;
      document.documentElement.style.setProperty('--accent', accent);
    }

    titleEl.textContent = shown.title || '未知曲目';
    var parts = [];
    if ((!simple || !config || config.showArtist) && shown.artist) parts.push(shown.artist);
    if ((!simple || !config || config.showAlbum) && shown.album && shown.album !== shown.title) {
      parts.push(shown.album);
    }
    var sepKey = (simple && config && config.textSeparator) || 'dot';
    var sepSpaced = SEPARATORS[sepKey];
    if (sepSpaced === undefined) sepSpaced = ' · ';
    var subtitle = parts.join(sepSpaced);
    artistEl.textContent = subtitle;
    artistEl.hidden = !subtitle;

    var inline = Boolean(simple && config && config.textLayout === 'inline');
    var sepChar = SEPARATOR_CHARS[sepKey] || '';
    sepEl.textContent = sepChar;
    sepEl.hidden = !inline || !subtitle || !sepChar;

    applyCover(shown.cover || '');
    /*
     * 进度条按「是否显示进度条」开关决定显隐，不再等 duration > 0：
     * 切歌瞬间新歌时长往往还没拿到，若先隐藏再显示会让卡片高度跳动、动画不连贯。
     * 时长未知时 tick() 会把进度归零并显示 0:00 / 0:00，拿到时长后再自然更新。
     */
    if (!simple || !config || config.showProgress) {
      progressEl.hidden = false;
      tick();
    } else {
      progressEl.hidden = true;
    }
    lastTrackKey = trackKeyOf(shown);
  }

  function animationOn(cfg) {
    if (!cfg) return true;
    return cfg.animation !== 'none';
  }

  function render() {
    var shown = displayState();
    // 高级模式不使用表单字段，内容项按「全部显示」处理。
    var simple = !config || config.cssMode !== 'advanced';
    var animate = simple && animationOn(config);
    if (!shown) {
      var wasLeaving = switching || card.classList.contains('leaving');
      if (switchTimer) {
        clearTimeout(switchTimer);
        switchTimer = null;
      }
      switching = false;
      pendingShown = null;
      lastTrackKey = null;
      document.body.classList.remove('playing');
      if (wasLeaving) {
        card.classList.remove('leaving');
        card.hidden = true;
      } else {
        setCardVisible(false, !animate);
      }
      return;
    }
    document.body.classList.toggle('playing', Boolean(shown.playing));
    var key = trackKeyOf(shown);

    if (switching) {
      // 退场动画进行中：只记录最新快照，不动 DOM，等动画结束再换成新歌内容。
      pendingShown = shown;
      return;
    }
    if (animate && !card.hidden && lastTrackKey !== null && key !== lastTrackKey) {
      /*
       * 切歌：先保持上一首的内容不动、播放退场动画；
       * 退场结束后再换成新歌内容并重新播入场动画。
       */
      switching = true;
      pendingShown = shown;
      // 若此时正好处于暂停隐藏的退场动画中，取消它原本的隐藏定时器，改由切歌流程接管。
      if (leaveTimer) {
        clearTimeout(leaveTimer);
        leaveTimer = null;
      }
      card.classList.add('leaving');
      switchTimer = setTimeout(function () {
        switchTimer = null;
        if (!switching) return;
        switching = false;
        var next = pendingShown;
        pendingShown = null;
        card.classList.remove('leaving');
        if (!next) return;
        var simpleNow = !config || config.cssMode !== 'advanced';
        var animateNow = simpleNow && animationOn(config);
        applyContent(next, simpleNow);
        setCardVisible(
          !(simpleNow && config && config.hideOnPause && !next.playing),
          !animateNow
        );
      }, LEAVE_MS);
      return;
    }
    applyContent(shown, simple);
    // 暂停时自动隐藏（仅简单模式）：暂停时播放退场动画，恢复播放立即重新显示。
    setCardVisible(!(simple && config && config.hideOnPause && !shown.playing), !animate);
  }

  window.addEventListener('message', function (event) {
    if (!embeddedPreview) return;
    if (event.origin !== window.location.origin) return;
    var data = event.data;
    if (!data || data.type !== 'sakura-overlay-config') return;
    gotLocalConfig = true;
    try {
      applyConfig(data.config);
    } catch (error) {
      // 忽略脏数据，保持当前配置
    }
  });

  // 直接打开 /overlay?preview=1 或父页面还没下发配置时的兜底：拉一次已保存配置。
  if (previewMode) {
    fetch('/api/config')
      .then(function (res) {
        return res.json();
      })
      .then(function (data) {
        if (!gotLocalConfig) applyConfig(data);
      })
      .catch(function () {
        // 忽略，保持默认配置
      });
  }

  var events = new EventSource('/events');
  events.addEventListener('config', function (event) {
    if (embeddedPreview) return;
    try {
      applyConfig(JSON.parse(event.data));
    } catch (error) {
      // 忽略脏数据，保持当前配置
    }
  });
  events.addEventListener('state', function (event) {
    try {
      state = JSON.parse(event.data);
    } catch (error) {
      return;
    }
    render();
  });

  setInterval(tick, 250);
})();
</script>
</body>
</html>
`;
