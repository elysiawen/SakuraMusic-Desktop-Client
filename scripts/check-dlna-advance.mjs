/**
 * 自动切下一首的判定回归。
 *
 * 每个用例都是真机上见过的一种「播完不切」或「误切」场景，用
 * `EvidenceBook` 的真实 API 跑一遍，断言最终结论。
 *
 * 跑法：node scripts/check-dlna-advance.mjs
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const srcPath = join(here, '../src/renderer/src/stores/lan/evidence.ts');
const src = readFileSync(srcPath, 'utf8');

/* ---------- 直接加载 TS 源码 ----------
 *
 * 用 Node 22 的原生类型擦除（`--experimental-strip-types`）跑真实源码，
 * 不做任何正则改写：改写过一遍的判定逻辑就不再是被测的那份代码了。
 */

const { EvidenceBook } = await import(pathToFileURL(srcPath).href);

/* ---------- 断言工具 ---------- */

let pass = 0;
let fail = 0;

function check(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  [OK ] ${name}`);
  } else {
    fail += 1;
    console.log(`  [BAD] ${name}${detail ? `  ${detail}` : ''}`);
  }
}

/**
 * 模拟一段轮询。
 *
 * `samples` 是每轮的样本；返回值是「有没有任何一轮被判成播完」。
 * 用假时钟推进 `Date.now`，让墙钟兜底那条路径可测。
 */
function run(book, id, samples) {
  let endedAt = -1;
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    samples.forEach((sample, index) => {
      const entry = book.note(id, sample);
      if (endedAt < 0 && book.ended(id, sample)) endedAt = index;
      now += sample.stepMs ?? 1500;
      void entry;
    });
  } finally {
    Date.now = realNow;
  }
  return endedAt;
}

/** 生成「正常播完」的样本序列：进度线性推进到末尾，然后停在某一状态。 */
function playThrough(total, tailState, { tailSamples = 3, zeroAtEnd = false } = {}) {
  const samples = [];
  for (let pos = 0; pos <= total; pos += 1.5) {
    samples.push({ state: 'PLAYING', positionSeconds: pos, durationSeconds: total });
  }
  for (let i = 0; i < tailSamples; i += 1) {
    samples.push({
      state: tailState,
      positionSeconds: zeroAtEnd ? 0 : total,
      durationSeconds: zeroAtEnd ? 0 : total,
    });
  }
  return samples;
}

console.log('='.repeat(72));
console.log('播完 → 自动切下一首');
console.log('='.repeat(72));

/* ---------- 1. 正常设备：报 STOPPED ---------- */
console.log('\n[正常设备：播完报 STOPPED]');
{
  const book = new EvidenceBook();
  book.reset('tv', 200);
  const at = run(book, 'tv', playThrough(200, 'STOPPED'));
  check('播完被判出', at >= 0, `endedAt=${at}`);
  check('不是在中间误判', at >= Math.floor(200 / 1.5) - 2, `endedAt=${at}`);
}

/* ---------- 2. Redmi 电视：播完归零 ---------- */
console.log('\n[Redmi 电视：播完进度和时长一起归零]');
{
  const book = new EvidenceBook();
  book.reset('tv', 200);
  const at = run(book, 'tv', playThrough(200, 'STOPPED', { zeroAtEnd: true }));
  check('归零后仍能判出播完', at >= 0, `endedAt=${at}`);
}

/* ---------- 3. 播完停在 TRANSITIONING（旧代码的死穴） ---------- */
console.log('\n[播完停在 TRANSITIONING]');
{
  const book = new EvidenceBook();
  book.reset('tv', 200);
  const at = run(book, 'tv', playThrough(200, 'TRANSITIONING'));
  check('能判出播完', at >= 0, `endedAt=${at}`);
}

/* ---------- 4. 播完停在 PAUSED_PLAYBACK（旧代码的死穴） ---------- */
console.log('\n[播完停在 PAUSED_PLAYBACK]');
{
  const book = new EvidenceBook();
  book.reset('tv', 200);
  const at = run(book, 'tv', playThrough(200, 'PAUSED_PLAYBACK'));
  check('能判出播完', at >= 0, `endedAt=${at}`);
}

/* ---------- 5. 播完永远报 PLAYING，进度冻住 ---------- */
console.log('\n[播完永远报 PLAYING，进度冻在末尾]');
{
  const book = new EvidenceBook();
  book.reset('tv', 200);
  const at = run(book, 'tv', playThrough(200, 'PLAYING', { tailSamples: 12 }));
  check('等够轮数后判出播完', at >= 0, `endedAt=${at}`);
}

/* ---------- 6. RelTime 恒为 0 的设备 ---------- */
console.log('\n[设备全程不报进度（RelTime 恒 0）]');
{
  const book = new EvidenceBook();
  book.reset('box', 120);
  // 每轮 1.5 秒，跑满 120 秒 = 80 轮，进度一直是 0。
  const samples = [];
  for (let i = 0; i < 80; i += 1) {
    samples.push({ state: 'PLAYING', positionSeconds: 0, durationSeconds: 0 });
  }
  samples.push({ state: 'STOPPED', positionSeconds: 0, durationSeconds: 0 });
  const at = run(book, 'box', samples);
  check('靠墙钟兜底判出播完', at >= 0, `endedAt=${at}`);
  check('没有提前误判', at >= 75, `endedAt=${at}`);
}

/* ---------- 7. 用户暂停在歌中间：绝不能切歌 ---------- */
console.log('\n[用户暂停在歌中间]');
{
  const book = new EvidenceBook();
  book.reset('tv', 200);
  const samples = [];
  for (let pos = 0; pos <= 60; pos += 1.5) {
    samples.push({ state: 'PLAYING', positionSeconds: pos, durationSeconds: 200 });
  }
  for (let i = 0; i < 20; i += 1) {
    samples.push({ state: 'PAUSED_PLAYBACK', positionSeconds: 60, durationSeconds: 200 });
  }
  const at = run(book, 'tv', samples);
  check('暂停在中间不判播完', at < 0, `endedAt=${at}`);
}

/* ---------- 8. 投过去没起来：不能一路跳完队列 ---------- */
console.log('\n[投过去没起来（容器不支持）]');
{
  const book = new EvidenceBook();
  book.reset('tv', 200);
  const samples = [];
  for (let i = 0; i < 20; i += 1) {
    samples.push({ state: 'STOPPED', positionSeconds: 0, durationSeconds: 0 });
  }
  const at = run(book, 'tv', samples);
  check('没响过就不算播完', at < 0, `endedAt=${at}`);
}

/* ---------- 9. 播放中偶发缓冲：不能误切 ---------- */
console.log('\n[播放中偶发 TRANSITIONING]');
{
  const book = new EvidenceBook();
  book.reset('tv', 200);
  const samples = [];
  for (let pos = 0; pos <= 120; pos += 1.5) {
    const buffering = pos > 40 && pos < 44;
    samples.push({
      state: buffering ? 'TRANSITIONING' : 'PLAYING',
      positionSeconds: pos,
      durationSeconds: 200,
    });
  }
  const at = run(book, 'tv', samples);
  check('中途缓冲不判播完', at < 0, `endedAt=${at}`);
}

/* ---------- 10. 上一首的陈旧进度不能被算进新歌 ---------- */
console.log('\n[新歌头两轮报的是上一首的进度]');
{
  const book = new EvidenceBook();
  book.reset('tv', 180);
  const samples = [
    { state: 'PLAYING', positionSeconds: 179, durationSeconds: 180 },
    { state: 'PLAYING', positionSeconds: 180, durationSeconds: 180 },
    { state: 'PLAYING', positionSeconds: 0.5, durationSeconds: 180 },
    { state: 'PLAYING', positionSeconds: 2, durationSeconds: 180 },
    { state: 'PLAYING', positionSeconds: 3.5, durationSeconds: 180 },
  ];
  const at = run(book, 'tv', samples);
  check('新歌刚起播不被判成播完', at < 0, `endedAt=${at}`);
}

/* ---------- 11. 单曲循环：同一首重推后还能再判 ---------- */
console.log('\n[单曲循环：同一首重推]');
{
  const book = new EvidenceBook();
  book.reset('tv', 100);
  const first = run(book, 'tv', playThrough(100, 'STOPPED'));
  book.reset('tv', 100);
  const second = run(book, 'tv', playThrough(100, 'STOPPED'));
  check('第一轮判出', first >= 0, `endedAt=${first}`);
  check('reset 后第二轮同样判出', second >= 0, `endedAt=${second}`);
}

/* ---------- 12. 传输错误不当作播完 ---------- */
console.log('\n[传输层报错]');
{
  const book = new EvidenceBook();
  book.reset('tv', 200);
  const samples = playThrough(200, 'STOPPED').map((item) => ({ ...item, errored: true }));
  const at = run(book, 'tv', samples);
  check('ERROR_OCCURRED 不触发切歌', at < 0, `endedAt=${at}`);
}

/* ---------- 源码层断言：关键分支真的存在 ---------- */
console.log('\n[源码：关键分支存在]');
check('ended 不再用永久 paused 标记挡判定', !/if \(entry\.paused\) return false/.test(src));
check('TRANSITIONING 不再直接 return false', !/sample\.state === 'TRANSITIONING'\s*\)\s*\{\s*return false/.test(src));
check('有停滞计数', /entry\.stalled/.test(src));
check('有墙钟兜底', /entry\.active/.test(src));
check('陈旧样本只过滤前两轮', /entry\.samples <= 2/.test(src));

console.log();
console.log('='.repeat(72));
console.log(`结果: ${pass} 通过 / ${fail} 失败`);
console.log('='.repeat(72));
process.exit(fail === 0 ? 0 : 1);
