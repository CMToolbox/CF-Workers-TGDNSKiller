/**
 * @file moderation.js 时长规则：翻倍不封顶、当日 23:59:59 截断、now+60 安全下限、疗程=序号。
 *
 * 全部用 node:test 的 mock timers 冻结 Date，避免“跑测试时恰好接近午夜”导致偶发失败。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { bumpViolation } from '../../src/db.js';
import { handleUpdate, invalidatePermissionCache } from '../../src/moderation.js';
import { dayEndSeconds, getTierMinutes } from '../../src/time.js';
import { silenceConsole } from './helpers/harness.mjs';
import { makeCtx, messageUpdate, noticeNormal } from './helpers/fixtures.mjs';

/** 上海时间 2025-04-01 10:00（离日界很远，不会触发截断）。 */
const MORNING_MS = Date.parse('2025-04-01T02:00:00Z');
/** 上海时间 2025-04-01 23:40（第 4 次会跨日，触发截断）。 */
const LATE_NIGHT_MS = Date.parse('2025-04-01T15:40:00Z');
/** 上海时间 2025-04-01 23:59:30（剩余时间不足 60 秒，触发安全下限）。 */
const LAST_SECOND_MS = Date.parse('2025-04-01T15:59:30Z');
/** 该时区当天的 23:59:59 对应的 unix 秒。 */
const APR1_DAY_END = 1743523199;

/**
 * 连续触发 n 次命中。
 * @param {any} ctx 上下文。
 * @param {number} chatId 群 ID。
 * @param {number[]} updateIds 依次使用的 update_id。
 * @returns {Promise<void>} 无返回值。
 */
async function hitTimes(ctx, chatId, updateIds) {
  for (const updateId of updateIds) {
    await handleUpdate(messageUpdate(updateId, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
  }
}

test('getTierMinutes 翻倍不封顶，且指数防溢出', () => {
  assert.equal(getTierMinutes(1, 5), 5);
  assert.equal(getTierMinutes(2, 5), 10);
  assert.equal(getTierMinutes(3, 5), 20);
  assert.equal(getTierMinutes(4, 5), 40);
  assert.equal(getTierMinutes(5, 5), 80);
  assert.equal(getTierMinutes(6, 5), 160);
  assert.equal(getTierMinutes(7, 5), 320, '第 7 次继续翻倍，没有封顶');
  assert.equal(getTierMinutes(0, 5), 5, 'count<1 按第 1 次');
  assert.equal(getTierMinutes(Number.NaN, 5), 5);
  assert.equal(getTierMinutes(1, 0), 5, '非法 base 回落 5');
  assert.equal(getTierMinutes(1, -3), 5);
  assert.ok(Number.isFinite(getTierMinutes(9999, 5)), '超大 count 也不能溢出成 Infinity');
  assert.equal(getTierMinutes(3, 5, 12), 12, 'maxMinutes>0 时参与限幅');
  assert.equal(getTierMinutes(1, 5, 12), 5, '限幅不会把小档位抬高');
  assert.equal(getTierMinutes(3, 5, 0), 20, 'max=0 表示不限');
});

test('时长按当日序号翻倍，疗程数 = 理论分钟 ÷ 5（10:00 场景）', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: MORNING_MS });
  const ctx = makeCtx();
  const chatId = -102001;
  const restore = silenceConsole();
  try {
    await hitTimes(ctx, chatId, [1, 2, 3, 4, 5]);

    const now = Math.floor(MORNING_MS / 1000);
    const restricts = ctx.stub.payloads('restrictChatMember');
    const expectedTiers = [5, 10, 20, 40, 80];
    assert.equal(restricts.length, 5);
    restricts.forEach((payload, index) => {
      assert.equal(payload.until_date, now + expectedTiers[index] * 60, `第 ${index + 1} 次应有 ${expectedTiers[index]} 分钟`);
      assert.equal(payload.use_independent_chat_permissions, true);
    });

    const notices = ctx.stub.payloads('sendMessage');
    expectedTiers.forEach((tier, index) => {
      assert.match(notices[index].text, new RegExp(`禁言${[1, 2, 4, 8, 16][index]}个疗程`), `第 ${index + 1} 次文案`);
    });
    // 第 4 次 40 分钟 → 8 个疗程，证明疗程由时长 ÷ 5 推导。
    assert.match(notices[3].text, /禁言8个疗程/);
    assert.doesNotMatch(notices[3].text, /禁言4个疗程/);
    // 第 2 次整段逐字校验：10 分钟 → 10:10 解禁。
    assert.equal(notices[1].text, noticeNormal({ courses: 2, minutes: 10, until: '10:10' }), '整段卡片文案逐字一致');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('23:40 的第 4 次被截到当日 23:59:59，但文案仍写 8 个疗程', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: LATE_NIGHT_MS });
  const ctx = makeCtx();
  const chatId = -102002;
  const restore = silenceConsole();
  try {
    // 预置 3 次当日违规，让本次成为第 4 次（理论 40 分钟，必然跨日）。
    for (let i = 0; i < 3; i += 1) {
      await bumpViolation(ctx.env.DB, {
        chatId,
        userId: 100000001,
        day: '2025-04-01',
        userName: 'Alice Wu',
        username: '',
        now: 1,
      });
    }
    await hitTimes(ctx, chatId, [10]);

    const payload = ctx.stub.payloads('restrictChatMember')[0];
    assert.equal(payload.until_date, APR1_DAY_END, 'until_date 必须正好是本地当日 23:59:59');
    assert.equal(payload.until_date, dayEndSeconds(new Date(LATE_NIGHT_MS), 'Asia/Shanghai'));

    const notice = ctx.stub.payloads('sendMessage')[0];
    assert.match(notice.text, /禁言8个疗程/, '疗程按理论分钟 ÷ 5，不按截断后的实际时长');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('剩余不足 60 秒时抬到 now+60，绝不产生永久禁言（23:59:30 场景）', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: LAST_SECOND_MS });
  const ctx = makeCtx();
  const chatId = -102003;
  const restore = silenceConsole();
  try {
    await hitTimes(ctx, chatId, [11]);

    const now = Math.floor(LAST_SECOND_MS / 1000);
    const payload = ctx.stub.payloads('restrictChatMember')[0];
    // 当日只剩 29 秒，min() 会得到 29 秒后 —— Telegram 会当成永久禁言，故抬到 now+60。
    assert.equal(payload.until_date, now + 60);
    assert.ok(payload.until_date > APR1_DAY_END, '为保证不永久禁言，允许略微越过午夜');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('MUTE_MAX_MINUTES 参与限幅，疗程按限幅后 12/5=2 计', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: MORNING_MS });
  const ctx = makeCtx({ envOverrides: { BASE_MUTE_MINUTES: '5', MUTE_MAX_MINUTES: '12' } });
  const chatId = -102004;
  const restore = silenceConsole();
  try {
    await hitTimes(ctx, chatId, [20, 21, 22]);
    const now = Math.floor(MORNING_MS / 1000);
    const minutes = ctx.stub.payloads('restrictChatMember').map((p) => (p.until_date - now) / 60);
    assert.deepEqual(minutes, [5, 10, 12], '第 3 次理论 20 分钟被限到 12');
    const notices = ctx.stub.payloads('sendMessage');
    assert.match(notices[2].text, /禁言2个疗程/);
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('自定义 BASE_MUTE_MINUTES 从该值起翻倍', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: MORNING_MS });
  const ctx = makeCtx({ envOverrides: { BASE_MUTE_MINUTES: '3' } });
  const chatId = -102005;
  const restore = silenceConsole();
  try {
    await hitTimes(ctx, chatId, [30, 31, 32]);
    const now = Math.floor(MORNING_MS / 1000);
    const minutes = ctx.stub.payloads('restrictChatMember').map((p) => (p.until_date - now) / 60);
    assert.deepEqual(minutes, [3, 6, 12]);
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('跨天后计数归零，回到基础时长与 1 个疗程', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: MORNING_MS });
  const ctx = makeCtx();
  const chatId = -102006;
  const restore = silenceConsole();
  try {
    for (let i = 0; i < 5; i += 1) {
      await bumpViolation(ctx.env.DB, {
        chatId,
        userId: 100000001,
        day: '2000-01-01',
        userName: 'W',
        username: '',
        now: 1,
      });
    }
    await hitTimes(ctx, chatId, [40]);

    const now = Math.floor(MORNING_MS / 1000);
    assert.equal(ctx.stub.payloads('restrictChatMember')[0].until_date, now + 300, '跨天回到 5 分钟');
    assert.match(ctx.stub.payloads('sendMessage')[0].text, /禁言1个疗程/);
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('RETURNING 为空回退查询时仍按序号翻倍', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: MORNING_MS });
  const ctx = makeCtx({ dbOptions: { returningEmpty: true } });
  const chatId = -102007;
  const restore = silenceConsole();
  try {
    await hitTimes(ctx, chatId, [50, 51, 52]);
    const now = Math.floor(MORNING_MS / 1000);
    const minutes = ctx.stub.payloads('restrictChatMember').map((p) => (p.until_date - now) / 60);
    assert.deepEqual(minutes, [5, 10, 20]);
    assert.match(ctx.stub.payloads('sendMessage')[2].text, /禁言4个疗程/);
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('自定义模板可用 {minutes} 理论值、{actual_minutes} 实际值与 {courses} 疗程数', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: LATE_NIGHT_MS });
  const ctx = makeCtx({
    envOverrides: { NOTICE_TEMPLATE: '{user}|{courses}|{minutes}|{actual_minutes}|{reason}' },
  });
  const chatId = -102008;
  const restore = silenceConsole();
  try {
    for (let i = 0; i < 3; i += 1) {
      await bumpViolation(ctx.env.DB, {
        chatId,
        userId: 100000001,
        day: '2025-04-01',
        userName: 'W',
        username: '',
        now: 1,
      });
    }
    await hitTimes(ctx, chatId, [60]);

    const text = ctx.stub.payloads('sendMessage')[0].text;
    // 理论 40 分钟，23:40 触发被截到 23:59:59（约 20 分钟），序号 4。
    assert.equal(text, '<a href="tg://user?id=100000001">Alice Wu</a>|8|40|20|DNS泄露');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});
