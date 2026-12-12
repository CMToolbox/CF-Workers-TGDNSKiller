/**
 * @file 单元测试：src/time.js —— 本地日键、当日 23:59:59 截断点、阶梯时长、疗程序号。
 *
 * 断言口径完全来自 team-lead 冻结的最终规格：
 * - 时长阶梯 = BASE_MUTE_MINUTES × 2^(count-1)，不封顶（5/10/20/40/80/160…）；
 * - 当日截断点 dayEndSeconds = 本地当天 23:59:59 的 unix 秒；
 * - 疗程数 = 当日第几次违规（coursesForCount(count) → 1/2/3/4…），与时长、与截断无关。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import * as time from '../src/time.js';

import { sec } from './helpers/stubs.js';

const SHANGHAI = 'Asia/Shanghai';

/**
 * 断言某个导出存在并返回它（缺失时给出可读的失败原因，而不是模块级崩溃）。
 * @param {string} name 导出名。
 * @returns {Function} 导出函数。
 */
function requireFn(name) {
  const fn = time[name];
  assert.equal(typeof fn, 'function', `src/time.js 未导出 ${name}（最终规格要求该导出）`);
  return fn;
}

/**
 * 调用 dayEndSeconds，容忍参数顺序（规格未规定 arg 顺序，两种顺序都接受）。
 * @param {Date} date 目标时刻。
 * @param {string} tzName 时区名。
 * @returns {number} unix 秒。
 */
function dayEnd(date, tzName) {
  const fn = requireFn('dayEndSeconds');
  const canonical = fn(date, tzName);
  if (Number.isFinite(canonical)) return canonical;
  const swapped = fn(tzName, date);
  return Number.isFinite(swapped) ? swapped : canonical;
}

/**
 * 调用 getTierMinutes（规格：getTierMinutes(count, baseMinutes)）。
 * @param {number} count 当日第几次。
 * @param {number} [base] 基准分钟。
 * @returns {number} 理论分钟。
 */
function tier(count, base) {
  const fn = requireFn('getTierMinutes');
  return base === undefined ? fn(count) : fn(count, base);
}

// ---------------------------------------------------------------- dayKey

test('dayKey：Asia/Shanghai 与 UTC 各自分日', () => {
  const dayKey = requireFn('dayKey');
  const instant = new Date('2026-12-12T16:30:00Z');

  assert.equal(dayKey(instant, SHANGHAI), '2026-12-13', 'UTC 16:30 已是上海次日 00:30');
  assert.equal(dayKey(instant, 'UTC'), '2026-12-12');
});

test('dayKey：跨 UTC 日界仍按本地日算（规格示例）', () => {
  const dayKey = requireFn('dayKey');
  // UTC 2026-12-12 16:30 = 上海 2026-12-13 00:30
  assert.equal(dayKey(new Date(sec('2026-12-12T16:30:00Z') * 1000), SHANGHAI), '2026-12-13');
  assert.equal(dayKey(new Date(sec('2026-12-12T15:59:59Z') * 1000), SHANGHAI), '2026-12-12');
  assert.equal(dayKey(new Date(sec('2026-12-12T16:00:00Z') * 1000), SHANGHAI), '2026-12-13');
});

test('dayKey：输出恒为 YYYY-MM-DD 且个位补零', () => {
  const dayKey = requireFn('dayKey');
  assert.equal(dayKey(new Date('2026-01-05T00:00:00Z'), 'UTC'), '2026-01-05');
  assert.match(dayKey(new Date('2026-01-05T00:00:00Z'), 'UTC'), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(dayKey(new Date('2026-12-31T16:00:00Z'), SHANGHAI), '2027-01-01');
});

test('dayKey：非法时区不抛错，回退到默认时区 Asia/Shanghai', () => {
  const dayKey = requireFn('dayKey');
  const instant = new Date(sec('2026-12-12T16:30:00Z') * 1000);
  let fallback;
  assert.doesNotThrow(() => {
    fallback = dayKey(instant, 'Not/A-Real-Zone');
  }, '非法 TZ 不得抛 RangeError（否则 webhook 会 500）');
  assert.match(String(fallback), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(fallback, dayKey(instant, SHANGHAI), '回退目标应为默认时区 Asia/Shanghai');
});

// --------------------------------------------------------- dayEndSeconds

test('dayEndSeconds：上海本地 23:59:59', () => {
  const now = new Date(sec('2026-12-13T02:00:00Z') * 1000); // 上海 10:00
  assert.equal(dayEnd(now, SHANGHAI), sec('2026-12-13T15:59:59Z'));
});

test('dayEndSeconds：23:40 触发时距当日结束还有 1199 秒', () => {
  const nowSec = sec('2026-12-13T15:40:00Z'); // 上海 23:40:00
  const endSec = dayEnd(new Date(nowSec * 1000), SHANGHAI);

  assert.equal(endSec, sec('2026-12-13T15:59:59Z'));
  assert.equal(endSec - nowSec, 1199);
});

test('dayEndSeconds：UTC 时区', () => {
  const now = new Date(sec('2026-06-01T10:20:00Z') * 1000);
  assert.equal(dayEnd(now, 'UTC'), sec('2026-06-01T23:59:59Z'));
});

test('dayEndSeconds：跨月边界 12-31 与跨年边界', () => {
  // 上海 2026-12-31 23:40 -> 当天 23:59:59，绝不能滑到下一天/下一年
  const dec31 = new Date(sec('2026-12-31T15:40:00Z') * 1000);
  assert.equal(dayEnd(dec31, SHANGHAI), sec('2026-12-31T15:59:59Z'));

  // 上海 2027-01-01 01:00 -> 2027-01-01 23:59:59
  const jan1 = new Date(sec('2026-12-31T17:00:00Z') * 1000);
  assert.equal(dayEnd(jan1, SHANGHAI), sec('2027-01-01T15:59:59Z'));

  // 月末 30 天 / 31 天都要正确
  assert.equal(dayEnd(new Date(sec('2026-02-28T05:00:00Z') * 1000), SHANGHAI), sec('2026-02-28T15:59:59Z'));
  assert.equal(dayEnd(new Date(sec('2026-04-30T15:00:00Z') * 1000), SHANGHAI), sec('2026-04-30T15:59:59Z'));
});

test('dayEndSeconds：返回值恒为整数秒且不早于当前时刻', () => {
  const now = new Date(sec('2026-12-13T02:00:00Z') * 1000);
  const endSec = dayEnd(now, SHANGHAI);
  assert.ok(Number.isInteger(endSec), `应为整数秒，实际 ${endSec}`);
  assert.ok(endSec >= sec('2026-12-13T02:00:00Z'));
});

// ---------------------------------------------------------- getTierMinutes

test('getTierMinutes：默认 base=5 时 1..6 次 = 5/10/20/40/80/160，不封顶', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => tier(n)), [5, 10, 20, 40, 80, 160]);
});

test('getTierMinutes：第 7、8 次继续翻倍，证明没有封顶', () => {
  assert.equal(tier(7), 320);
  assert.equal(tier(8), 640);
});

test('getTierMinutes：支持自定义 base', () => {
  assert.deepEqual([1, 2, 3, 4].map((n) => tier(n, 3)), [3, 6, 12, 24]);
  assert.deepEqual([1, 2, 3].map((n) => tier(n, 10)), [10, 20, 40]);
});

test('getTierMinutes：count<1 / 非法 count 按第 1 次处理', () => {
  assert.equal(tier(0), 5);
  assert.equal(tier(-3), 5);
  assert.equal(tier(Number.NaN), 5);
  assert.equal(tier(0, 7), 7);
});

test('getTierMinutes：非法 base 回退 5', () => {
  assert.equal(tier(1, 0), 5);
  assert.equal(tier(1, -5), 5);
  assert.equal(tier(1, Number.NaN), 5);
  assert.equal(tier(1, 'abc'), 5);
});

test('getTierMinutes：超大 count 不溢出为 Infinity/NaN', () => {
  for (const count of [512, 1024, 2000, 100000]) {
    const minutes = tier(count);
    assert.ok(Number.isFinite(minutes), `count=${count} 得到非有限值 ${minutes}`);
    assert.ok(minutes > 0, `count=${count} 得到非正数 ${minutes}`);
    assert.ok(Number.isInteger(minutes), `count=${count} 得到非整数 ${minutes}`);
  }
  // 阶梯必须单调不减
  let prev = 0;
  for (let n = 1; n <= 40; n += 1) {
    const minutes = tier(n);
    assert.ok(minutes >= prev, `第 ${n} 次 ${minutes} 小于前一次 ${prev}`);
    prev = minutes;
  }
});

// ------------------------------------------------------- coursesForCount

test('coursesForCount：疗程数 = 当日违规序号 1/2/3/4/12', () => {
  const coursesForCount = requireFn('coursesForCount');
  assert.equal(coursesForCount(1), 1);
  assert.equal(coursesForCount(2), 2);
  assert.equal(coursesForCount(3), 3);
  assert.equal(coursesForCount(4), 4);
  assert.equal(coursesForCount(12), 12);
});

test('coursesForCount：与禁言时长、与当日截断都无关', () => {
  const coursesForCount = requireFn('coursesForCount');
  // 第 1..4 次的疗程数恒等于序号，不随时长翻倍而变化（第 4 次是 4，不是 8）
  const courses = [1, 2, 3, 4].map((n) => coursesForCount(n));
  assert.deepEqual(courses, [1, 2, 3, 4]);
  // 23:40 的第 4 次：理论 40 分钟但实际只禁到 23:59:59，文案仍是第 4 个疗程
  assert.equal(coursesForCount(4), 4);
});

test('coursesForCount：非正数/非法输入至少 1 个疗程', () => {
  const coursesForCount = requireFn('coursesForCount');
  assert.equal(coursesForCount(0), 1);
  assert.equal(coursesForCount(-10), 1);
  assert.equal(coursesForCount(Number.NaN), 1);
  assert.equal(coursesForCount(undefined), 1);
  // 数字字符串经 Number 强转后按数值处理（'abc' 这类无法解析的才回落 1）。
  assert.equal(coursesForCount('3'), 3);
  assert.equal(coursesForCount('abc'), 1);
});
