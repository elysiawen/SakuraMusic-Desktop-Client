/**
 * 续播定位（`resumeAt`）回归。
 *
 * 每个用例模拟一种真机时序，断言「最终有没有停在用户原来听到的位置」。
 *
 * 跑法：node --experimental-strip-types --no-warnings scripts/check-dlna-resume.mjs
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const srcPath = join(here, '../src/renderer/src/stores/lan/resume.ts');
const src = readFileSync(srcPath, 'utf8');

/* `resume.ts` 用了 window.setTimeout，Node 里没有 window。 */
globalThis.window ??= globalThis;

const { resumeAt } = await import(pathToFileURL(srcPath).href);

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
 * 造一个假设备。
 *
 * `acceptAfter` 表示前几次 seek 被拒（真机就是这样：LOAD 还没准备好），
 * 之后才接受。`ignoreAll` 模拟完全不支持定位的坏设备。
 */
function fakeDevice({ acceptAfter = 1, ignoreAll = false, startAt = 0, driftPerTick = 0 } = {}) {
  let position = startAt;
  let seeks = 0;
  let accepted = false;
  const state = {
    get seeks() {
      return seeks;
    },
    get position() {
      return position;
    },
    attempt: {
      position: async () => {
        position += driftPerTick;
        return position;
      },
      seek: async (seconds) => {
        seeks += 1;
        if (ignoreAll) return;
        if (seeks >= acceptAfter) {
          accepted = true;
          position = seconds;
        }
      },
    },
  };
  return state;
}

console.log('='.repeat(72));
console.log('投送后续播（从当前播放位置继续）');
console.log('='.repeat(72));

/* ---------- 1. 正常设备：第一次就接受 ---------- */
console.log('\n[设备立刻接受定位]');
{
  const dev = fakeDevice({ acceptAfter: 1 });
  const result = await resumeAt(75, dev.attempt);
  check('续播成功', result.ok === true, JSON.stringify(result));
  check('停在目标位置', Math.abs(dev.position - 75) <= 3, `position=${dev.position}`);
}

/* ---------- 2. 前三次拒收（真机常见：LOAD 还没就绪） ---------- */
console.log('\n[前三次拒收，之后接受]');
{
  const dev = fakeDevice({ acceptAfter: 3 });
  const result = await resumeAt(120, dev.attempt);
  check('重试后成功', result.ok === true, JSON.stringify(result));
  check('停在目标位置', Math.abs(dev.position - 120) <= 3, `position=${dev.position}`);
  check('确实重试了', result.tries > 1, `tries=${result.tries}`);
}

/* ---------- 3. 设备完全不支持定位 ---------- */
console.log('\n[设备完全不接受定位]');
{
  const dev = fakeDevice({ ignoreAll: true });
  const result = await resumeAt(90, dev.attempt);
  check('不谎报成功', result.ok === false, JSON.stringify(result));
  check('有限次放弃', result.tries <= 6, `tries=${result.tries}`);
}

/* ---------- 4. 从头放：不该发任何 seek ---------- */
console.log('\n[从头放（目标 < 1 秒）]');
{
  const dev = fakeDevice({ acceptAfter: 1 });
  const result = await resumeAt(0, dev.attempt);
  check('直接成功', result.ok === true);
  check('一次 seek 都不发', dev.seeks === 0, `seeks=${dev.seeks}`);
}

/* ---------- 5. 设备已经在目标位置 ---------- */
console.log('\n[设备本来就在目标位置]');
{
  const dev = fakeDevice({ acceptAfter: 1, startAt: 60 });
  const result = await resumeAt(60, dev.attempt);
  check('确认成功', result.ok === true, JSON.stringify(result));
  check('停在目标位置', Math.abs(dev.position - 60) <= 3, `position=${dev.position}`);
}

/* ---------- 6. 设备从头播、进度在推进 ---------- */
console.log('\n[设备没接受定位，从头播且进度在走]');
{
  const dev = fakeDevice({ ignoreAll: true, startAt: 0, driftPerTick: 0.5 });
  const result = await resumeAt(180, dev.attempt);
  check('不误判成成功', result.ok === false, JSON.stringify(result));
}

/* ---------- 7. 用户中途退出投放 ---------- */
console.log('\n[续播途中用户退出投放]');
{
  const dev = fakeDevice({ ignoreAll: true });
  let calls = 0;
  const result = await resumeAt(100, dev.attempt, {
    cancelled: () => {
      calls += 1;
      return calls > 2;
    },
  });
  check('及时停手', result.ok === false, JSON.stringify(result));
  check('没有跑满全部轮次', result.tries <= 3, `tries=${result.tries}`);
}

/* ---------- 8. 进度读不到（设备一时没答） ---------- */
console.log('\n[读进度失败]');
{
  let seeks = 0;
  const result = await resumeAt(50, {
    position: async () => {
      throw new Error('SOAP timeout');
    },
    seek: async () => {
      seeks += 1;
    },
  });
  check('读不到不崩', result.ok === false, JSON.stringify(result));
  check('仍然尝试过下发', seeks > 0, `seeks=${seeks}`);
}

/* ---------- 9. seek 抛错也要继续重试 ---------- */
console.log('\n[seek 抛错]');
{
  let attempts = 0;
  let accepted = false;
  const result = await resumeAt(70, {
    position: async () => (accepted ? 70 : 0),
    seek: async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('701 Transition not available');
      accepted = true;
    },
  });
  check('抛错后仍重试成功', result.ok === true, JSON.stringify(result));
}

console.log();
console.log('='.repeat(72));
console.log(`结果: ${pass} 通过 / ${fail} 失败`);
console.log('='.repeat(72));
process.exit(fail === 0 ? 0 : 1);
