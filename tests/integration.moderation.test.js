/**
 * @file 集成测试：src/moderation.js + src/index.js —— 用真实 handleUpdate/worker.fetch 跑完整链路。
 *
 * 外部世界全部替换：D1 -> 内存假实现，api.telegram.org -> fetch stub，Date -> node:test 冻结。
 * 断言只看**最终发出的 fetch payload**（管理动作、until_date、权限位、文案），
 * 因此不绑死内部函数命名，也不允许源码改动偷偷绕过。
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { loadConfig } from '../src/config.js';
import worker from '../src/index.js';
import { handleUpdate } from '../src/moderation.js';

import {
  BOT_ID,
  GROUP_CHAT_ID,
  TARGET_USER,
  captureConsole,
  createFakeDb,
  createTelegramStub,
  makeEnv,
  makeGroupUpdate,
  sec,
} from './helpers/stubs.js';

/** 控制台输出入栈，避免预期内的 warn/error 刷屏（断言失败时可人工翻看）。 */
const logs = captureConsole();
after(() => logs.restore());

/** 上海 2026-12-13 10:00（安全时刻，不会触发当日截断）。 */
const NOW_10AM = sec('2026-12-13T02:00:00Z');
/** 上海 2026-12-13 23:40（第 4 次应为理论 40 分钟，但被截断）。 */
const NOW_2340 = sec('2026-12-13T15:40:00Z');
/** 上海 2026-12-13 当天 23:59:59。 */
const DAY_END = sec('2026-12-13T15:59:59Z');

/** 把 unix 秒按东八区渲染成 HH:MM（集成测试固定用 Asia/Shanghai）。 */
function clock(unixSec) {
  const date = new Date((unixSec + 8 * 3600) * 1000);
  return `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`;
}

/**
 * 期望的患者提醒文案（普通成员，默认模板）。
 * @param {number} courses 疗程数（理论分钟 ÷ 5）。
 * @param {{minutes?: number, until?: string, base?: number}} [opts] 覆盖项。
 * @returns {string} 四行文案。
 */
function notice(courses, opts = {}) {
  const minutes = opts.minutes ?? courses * 5;
  const until = opts.until ?? clock((opts.base ?? NOW_10AM) + minutes * 60);
  return (
    `👤 <b>患者</b>: <a href="tg://user?id=${TARGET_USER.id}">Alice Wu</a>(<code>${TARGET_USER.id}</code>)\n` +
    '📋 <b>确诊</b>: 急性 <b>DNS泄露</b> 综合征\n' +
    `💊 <b>医嘱</b>: 禁言${courses}个疗程\n` +
    `⏱ <b>疗程</b>: ${minutes}分钟（${until} 自动出院）`
  );
}

/**
 * 期望的患者提醒文案（管理员/群主，不禁言）。
 * @param {number} courses 疗程数。
 * @param {{minutes?: number}} [opts] 覆盖项。
 * @returns {string} 四行文案。
 */
function noticeAdmin(courses, opts = {}) {
  const minutes = opts.minutes ?? courses * 5;
  return (
    `👤 <b>患者</b>: <a href="tg://user?id=${TARGET_USER.id}">Alice Wu</a>(<code>${TARGET_USER.id}</code>)\n` +
    '📋 <b>确诊</b>: 急性 <b>DNS泄露</b> 综合征\n' +
    '💊 <b>医嘱</b>: 记入病案，免予禁言\n' +
    `⏱ <b>疗程</b>: 本应${courses}个疗程（${minutes}分钟）`
  );
}

/** 记录哪些测试上下文已经启用过 Date mock（enable 不能重复调用）。 */
const timersStarted = new WeakSet();

/**
 * 冻结时间；同一测试内多次调用时改用 setTime。
 * @param {import('node:test').TestContext} t 测试上下文。
 * @param {number} nowSec 目标时刻（unix 秒）。
 * @returns {void}
 */
function freezeTime(t, nowSec) {
  if (timersStarted.has(t)) {
    t.mock.timers.setTime(nowSec * 1000);
    return;
  }
  t.mock.timers.enable({ apis: ['Date'], now: nowSec * 1000 });
  t.after(() => t.mock.timers.reset());
  timersStarted.add(t);
}

/**
 * 建立一套隔离的测试环境。
 * @param {import('node:test').TestContext} t 测试上下文（用来自动清理 Date mock）。
 * @param {Object} [options] 选项。
 * @returns {{db: any, stub: any, env: any, cfg: any}} 夹具。
 */
function setup(t, options = {}) {
  freezeTime(t, options.now ?? NOW_10AM);

  const db = createFakeDb();
  const stub = createTelegramStub(options.stub ?? {});
  t.after(() => stub.restore());

  const env = makeEnv(db, options.env ?? {});
  return { db, stub, env, cfg: loadConfig(env) };
}

/**
 * 投递一条 update。
 * @param {any} ctx 夹具。
 * @param {Record<string, any>} update Telegram update。
 * @returns {Promise<void>} 完成。
 */
async function deliver(ctx, update) {
  await handleUpdate(update, ctx.env, ctx.cfg);
}

/**
 * 造一条命中关键字的群消息。
 * @param {number} index 序号（同时用作 update_id / message_id 偏移）。
 * @param {Record<string, any>} [overrides] 覆盖项。
 * @returns {Record<string, any>} update。
 */
function hit(index, overrides = {}) {
  return makeGroupUpdate({
    updateId: 9000 + index,
    messageId: 500 + index,
    text: `第 ${index} 次：DNS泄露 了`,
    ...overrides,
  });
}

/**
 * 断言假 D1 没有遇到未支持的 SQL（否则失败原因会伪装成“没动作”）。
 * @param {any} db 假 D1。
 * @returns {void}
 */
function assertDbSupported(db) {
  assert.deepEqual(db.__unsupported, [], `假 D1 未支持的 SQL：${db.__unsupported.join(' || ')}`);
}

// ------------------------------------------------ 1. 阶梯时长（正常时刻）

test('命中三连：5 / 10 / 20 分钟，疗程依次 1 / 2 / 3', async (t) => {
  const ctx = setup(t);

  for (const index of [1, 2, 3]) {
    await deliver(ctx, hit(index));
  }

  assertDbSupported(ctx.db);

  const restricts = ctx.stub.payloads('restrictChatMember');
  assert.equal(restricts.length, 3, '三次命中应各禁言一次');
  assert.deepEqual(
    restricts.map((p) => p.until_date),
    [NOW_10AM + 300, NOW_10AM + 600, NOW_10AM + 1200],
    'theory: base×2^(n-1) = 5/10/20 分钟',
  );

  const notices = ctx.stub.payloads('sendMessage').map((p) => p.text);
  assert.deepEqual(notices, [notice(1), notice(2), notice(4)], '疗程数 = 理论分钟 ÷ 5：5/10/20 → 1/2/4');

  for (const payload of ctx.stub.payloads('sendMessage')) {
    assert.equal(payload.parse_mode, 'HTML');
    assert.equal(payload.chat_id, GROUP_CHAT_ID);
  }
  assert.deepEqual(
    ctx.stub.payloads('deleteMessage').map((p) => p.message_id),
    [501, 502, 503],
    '应当逐条删除违规消息',
  );
});

test('第 4 次：理论 40 分钟（不封顶）', async (t) => {
  const ctx = setup(t);
  for (const index of [1, 2, 3, 4]) {
    await deliver(ctx, hit(index));
  }

  const restrict = ctx.stub.last('restrictChatMember');
  assert.equal(restrict.until_date, NOW_10AM + 40 * 60, '第 4 次必须是 40 分钟，不能封顶在 20 分钟');
  assert.equal(ctx.stub.last('sendMessage').text, notice(8));
});

// ------------------------------------------------ 2. 当日 23:59:59 截断

test('23:40 的第 4 次：until_date 截断到当天 23:59:59，但文案仍写 4 个疗程', async (t) => {
  const ctx = setup(t, { now: NOW_2340 });
  for (const index of [1, 2, 3, 4]) {
    await deliver(ctx, hit(index));
  }

  const restricts = ctx.stub.payloads('restrictChatMember');
  assert.equal(restricts.length, 4);

  // 第 3 次：20 分钟会跨到 24:00，同样要截断
  assert.equal(restricts[2].until_date, DAY_END, '第 3 次（20 分钟）也应截断到 23:59:59');

  // 第 4 次：理论 40 分钟 -> 实际截断到 23:59:59
  assert.equal(restricts[3].until_date, DAY_END, '第 4 次的 until_date 必须是当天 23:59:59');
  assert.notEqual(restricts[3].until_date, NOW_2340 + 40 * 60, '不得按 now+2400 直算');

  const notices = ctx.stub.payloads('sendMessage').map((p) => p.text);
  assert.equal(notices[3], notice(8, { until: '23:59' }), '40 分钟 → 8 个疗程，不随截断变化');
});

test('文案三口径分离：{minutes}=理论 40 / {actual_minutes}=实际 20 / {courses}=序号 4', async (t) => {
  const ctx = setup(t, {
    now: NOW_2340,
    env: { NOTICE_TEMPLATE: '{user}|{minutes}|{actual_minutes}|{courses}|{reason}' },
  });
  for (const index of [1, 2, 3, 4]) {
    await deliver(ctx, hit(index));
  }

  const text = ctx.stub.last('sendMessage').text;
  assert.equal(
    text,
    '<a href="tg://user?id=100000001">Alice Wu</a>|40|20|8|DNS泄露',
    `理论分钟 / 实际分钟 / 序号的取值不符合规格：${text}`,
  );
});

test('MUTE_MAX_MINUTES=12：第 3 次理论 20 分钟被限到 12 分钟，疗程仍是 3', async (t) => {
  const ctx = setup(t, { env: { MUTE_MAX_MINUTES: '12' } });
  for (const index of [1, 2, 3]) {
    await deliver(ctx, hit(index));
  }

  assert.deepEqual(
    ctx.stub.payloads('restrictChatMember').map((p) => p.until_date),
    [NOW_10AM + 300, NOW_10AM + 600, NOW_10AM + 720],
    '第 3 次应被 maxMinutes=12 限到 12 分钟（720 秒）',
  );
  assert.deepEqual(
    ctx.stub.payloads('sendMessage').map((p) => p.text),
    [notice(1), notice(2), notice(2, { minutes: 12, until: '10:12' })],
    '限幅会改变分钟数，因而疗程按 12/5=2 计',
  );
});

test('底线保护：距当日结束不足 60 秒时，until_date 取 now+60', async (t) => {
  const nowSec = sec('2026-12-13T15:59:30Z'); // 上海 23:59:30，距 23:59:59 只有 29 秒
  const ctx = setup(t, { now: nowSec });

  await deliver(ctx, hit(1));

  const restrict = ctx.stub.last('restrictChatMember');
  assert.equal(restrict.until_date, nowSec + 60, '不足 60 秒必须抬到 now+60（Telegram 会把 <30 秒当永久禁言）');
  assert.ok(restrict.until_date > DAY_END, '抬到 now+60 后允许越过当日边界');
});

// ------------------------------------------------ 3. 计数维度与次日重置

test('次日再犯：计数重置为 1 -> 5 分钟 / 1 个疗程', async (t) => {
  const ctx = setup(t, { now: NOW_10AM });

  await deliver(ctx, hit(1));
  await deliver(ctx, hit(2));
  assert.equal(ctx.stub.last('restrictChatMember').until_date, NOW_10AM + 600, '当日第 2 次应为 10 分钟');

  const nextDay = sec('2026-12-14T02:00:00Z'); // 上海 2026-12-14 10:00
  t.mock.timers.setTime(nextDay * 1000);

  await deliver(ctx, hit(3));

  const restrict = ctx.stub.last('restrictChatMember');
  assert.equal(restrict.until_date, nextDay + 300, '次日第一次必须重新从 5 分钟起');
  assert.equal(ctx.stub.last('sendMessage').text, notice(1));

  assert.equal(ctx.db.__row(GROUP_CHAT_ID, TARGET_USER.id, '2026-12-13').count, 2);
  assert.equal(ctx.db.__row(GROUP_CHAT_ID, TARGET_USER.id, '2026-12-14').count, 1);
});

test('计数按 (chat_id, user_id, 本地 day)：跨 UTC 日界仍算上海当日', async (t) => {
  const nowSec = sec('2026-12-12T16:30:00Z'); // = 上海 2026-12-13 00:30
  const ctx = setup(t, { now: nowSec });

  await deliver(ctx, hit(1));

  const row = ctx.db.__row(GROUP_CHAT_ID, TARGET_USER.id, '2026-12-13');
  assert.ok(row !== null, `day 键应为本地日 2026-12-13，实际行：${JSON.stringify(ctx.db.__rows())}`);
  assert.equal(row.count, 1);
  assert.equal(ctx.db.__row(GROUP_CHAT_ID, TARGET_USER.id, '2026-12-12'), null, '不得按 UTC 日 12-12 记账');
  assert.equal(ctx.stub.last('restrictChatMember').until_date, nowSec + 300);
});

test('计数按 chat 隔离：不同群同一天各自从 1 开始', async (t) => {
  const ctx = setup(t);
  const otherChat = -1009999999999;

  await deliver(ctx, hit(1));
  await deliver(ctx, hit(2));
  await deliver(ctx, hit(3, { chatId: otherChat }));

  assert.equal(ctx.stub.last('restrictChatMember').until_date, NOW_10AM + 300, '新群第一次应为 5 分钟');
  assert.equal(ctx.db.__row(otherChat, TARGET_USER.id, '2026-12-13').count, 1);
});

// ------------------------------------------------ 4. 幂等

test('幂等：同一 update_id 重复投递，第二次零动作', async (t) => {
  const ctx = setup(t);
  const update = hit(1);

  await deliver(ctx, update);
  const actionsAfterFirst = ctx.stub.actionCalls().length;
  const restrictsAfterFirst = ctx.stub.count('restrictChatMember');

  await deliver(ctx, update);

  assert.equal(ctx.stub.count('restrictChatMember'), restrictsAfterFirst, '重复投递不得再次禁言');
  assert.equal(ctx.stub.actionCalls().length, actionsAfterFirst, '重复投递不得产生任何管理动作');
  assert.equal(ctx.db.__row(GROUP_CHAT_ID, TARGET_USER.id, '2026-12-13').count, 1, '重复投递不得递增计数');
  assert.equal(ctx.stub.last('sendMessage').text, notice(1));
});

// ------------------------------------------------ 5. 权限自检矩阵

test('权限自检：creator / 双权限 administrator 才动作，其余零动作静默', async (t) => {
  const cases = [
    { name: 'creator', member: { status: 'creator' }, expectAction: true },
    {
      name: 'administrator（删+禁都有）',
      member: { status: 'administrator', can_delete_messages: true, can_restrict_members: true },
      expectAction: true,
    },
    {
      name: 'administrator（缺 can_restrict_members）',
      member: { status: 'administrator', can_delete_messages: true },
      expectAction: false,
    },
    {
      name: 'administrator（缺 can_delete_messages）',
      member: { status: 'administrator', can_restrict_members: true },
      expectAction: false,
    },
    { name: 'member', member: { status: 'member' }, expectAction: false },
    { name: 'restricted', member: { status: 'restricted', is_member: true }, expectAction: false },
    { name: 'left', member: { status: 'left' }, expectAction: false },
  ];

  for (const [index, scenario] of cases.entries()) {
    const chatId = -1007000000000 - index;
    const ctx = setup(t, {
      stub: { botMember: scenario.member },
      env: { EXEMPT_ADMINS: 'false' },
    });

    await deliver(
      ctx,
      makeGroupUpdate({ updateId: 4000 + index, messageId: 100 + index, chatId, text: 'DNS泄露' }),
    );

    if (scenario.expectAction) {
      assert.equal(ctx.stub.count('restrictChatMember'), 1, `${scenario.name} 应执行禁言`);
      assert.equal(ctx.stub.count('sendMessage'), 1, `${scenario.name} 应发提醒`);
    } else {
      assert.deepEqual(
        ctx.stub.actionCalls(),
        [],
        `${scenario.name} 必须零动作（不删、不禁、不提醒），实际：${JSON.stringify(
          ctx.stub.actionCalls().map((c) => c.method),
        )}`,
      );
      assert.equal(ctx.db.__violations.size, 0, `${scenario.name} 不得写入 D1`);
    }
    assertDbSupported(ctx.db);
  }
});

test('权限自检：getChatMember 失败（被踢/网络错误）按无权限静默', async (t) => {
  const ctx = setup(t, { stub: { failGetChatMember: true } });

  await deliver(ctx, hit(1));

  assert.deepEqual(ctx.stub.actionCalls(), []);
  assert.equal(ctx.db.__violations.size, 0);
});

// ------------------------------------------------ 6. 管理员 / 群主：照删照提醒、只是不禁言

test('目标是管理员/群主：删消息 + 发提醒，但不调用禁言', async (t) => {
  for (const [index, status] of ['administrator', 'creator'].entries()) {
    const chatId = -1008000000000 - index;
    const ctx = setup(t, {
      stub: { botMember: { status: 'creator' }, targetMember: { status } },
    });

    await deliver(
      ctx,
      makeGroupUpdate({ updateId: 5000 + index, messageId: 200 + index, chatId, text: 'DNS泄露' }),
    );

    assert.equal(ctx.stub.count('deleteMessage'), 1, `目标为 ${status} 时仍应删除消息`);
    assert.equal(ctx.stub.count('restrictChatMember'), 0, `目标为 ${status} 时不得尝试禁言（Telegram 会 400）`);
    assert.equal(ctx.stub.last('sendMessage').text, noticeAdmin(1), `目标为 ${status} 时提醒照发（管理员文案）`);
    assert.equal(ctx.db.__violations.size, 1, '管理员命中也要计数，否则无法自测疗程数');
  }
});

test('管理员三连命中：疗程依次 1/2/4，且全程零次禁言', async (t) => {
  const ctx = setup(t, {
    stub: { botMember: { status: 'creator' }, targetMember: { status: 'creator' } },
  });

  for (const index of [1, 2, 3]) {
    await deliver(ctx, makeGroupUpdate({ updateId: 5200 + index, messageId: 300 + index, text: 'DNS泄露' }));
  }

  assert.equal(ctx.stub.count('restrictChatMember'), 0, '群主全程不应被尝试禁言');
  assert.equal(ctx.stub.count('deleteMessage'), 3);
  assert.deepEqual(
    ctx.stub.payloads('sendMessage').map((p) => p.text),
    [noticeAdmin(1), noticeAdmin(2), noticeAdmin(4)],
    '管理员不写禁言，但疗程按分钟 ÷ 5 照算',
  );
});

test('已移除的 EXEMPT_ADMINS 变量不再有任何效果', async (t) => {
  const ctx = setup(t, {
    stub: { botMember: { status: 'creator' }, targetMember: { status: 'administrator' } },
    env: { EXEMPT_ADMINS: 'false' },
  });

  await deliver(ctx, hit(1));

  assert.equal(ctx.stub.count('deleteMessage'), 1, '旧变量为 false 也照删');
  assert.equal(ctx.stub.count('restrictChatMember'), 0, '旧变量为 false 也不禁言管理员');
  assert.equal(ctx.stub.last('sendMessage').text, noticeAdmin(1), '旧变量不影响提醒');
});

// ------------------------------------------------ 7. 失败容错

test('restrictChatMember 400 not enough rights：不发提醒、不抛错、webhook 仍 200', async (t) => {
  const ctx = setup(t, { stub: { failRestrict: true } });

  const request = new Request('https://bot.example.com/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(hit(1)),
  });

  const response = await worker.fetch(request, ctx.env, {});

  assert.equal(response.status, 200, 'webhook 必须回 200，否则 Telegram 会无限重投');
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(ctx.stub.count('restrictChatMember'), 1, '确实尝试过禁言');
  assert.equal(ctx.stub.count('sendMessage'), 0, '禁言失败绝不能发“已禁言”提醒（谎报）');
  assert.equal(ctx.stub.count('deleteMessage'), 1, '删消息在禁言之前，应已执行');
});

test('deleteMessage 400：仍继续禁言并成功发提醒', async (t) => {
  const ctx = setup(t, { stub: { failDelete: true } });

  await deliver(ctx, hit(1));

  assert.equal(ctx.stub.count('deleteMessage'), 1);
  assert.equal(ctx.stub.count('restrictChatMember'), 1, '删消息失败不得中断禁言');
  assert.equal(ctx.stub.last('sendMessage').text, notice(1));
});

// ------------------------------------------------ 8. 内容识别

test('媒体消息：caption 命中关键字也要处理', async (t) => {
  const ctx = setup(t);

  await deliver(ctx, makeGroupUpdate({ updateId: 6100, messageId: 610, caption: '看图 DNS泄露 了' }));

  assert.equal(ctx.stub.count('restrictChatMember'), 1);
  assert.equal(ctx.stub.last('sendMessage').text, notice(1));
});

// ------------------------------------------------ 9. 禁言 payload 形状

test('禁言 payload：14 个权限键全 false + use_independent_chat_permissions + 数值 until_date', async (t) => {
  const ctx = setup(t);

  await deliver(ctx, hit(1));

  const payload = ctx.stub.last('restrictChatMember');
  assert.equal(payload.chat_id, GROUP_CHAT_ID);
  assert.equal(payload.user_id, TARGET_USER.id);
  assert.equal(payload.use_independent_chat_permissions, true);

  const permissions = payload.permissions;
  assert.equal(typeof permissions, 'object');
  const keys = Object.keys(permissions);
  assert.equal(keys.length, 14, `应有 14 个权限键，实际 ${keys.length}：${keys.join(',')}`);
  for (const key of [
    'can_send_messages',
    'can_send_audios',
    'can_send_documents',
    'can_send_photos',
    'can_send_videos',
    'can_send_video_notes',
    'can_send_voice_notes',
    'can_send_polls',
    'can_send_other_messages',
    'can_add_web_page_previews',
    'can_change_info',
    'can_invite_users',
    'can_pin_messages',
    'can_manage_topics',
  ]) {
    assert.equal(permissions[key], false, `${key} 必须显式为 false`);
  }
  assert.equal(typeof payload.until_date, 'number');
  assert.ok(Number.isInteger(payload.until_date), 'until_date 必须是整数 unix 秒');
  assert.equal(payload.until_date, NOW_10AM + 300);
});

// ------------------------------------------------ 10. 过滤：零 API 调用

test('过滤：私聊 / channel_post / is_bot / 匿名 / 空文本 / 无关键字 -> 零 API 调用', async (t) => {
  const scenarios = [
    ['私聊', () => makeGroupUpdate({ updateId: 7001, chatType: 'private', text: 'DNS泄露' })],
    [
      'channel_post',
      () =>
        makeGroupUpdate({ updateId: 7002, kind: 'channel_post', chatType: 'channel', text: 'DNS泄露' }),
    ],
    [
      'from.is_bot=true',
      () =>
        makeGroupUpdate({ updateId: 7003, from: { id: 999, is_bot: true, first_name: 'Bot' }, text: 'DNS泄露' }),
    ],
    [
      '匿名管理员（无 from，有 sender_chat）',
      () =>
        makeGroupUpdate({
          updateId: 7004,
          from: undefined,
          senderChat: { id: GROUP_CHAT_ID, type: 'supergroup' },
          text: 'DNS泄露',
        }),
    ],
    ['纯文本为空', () => makeGroupUpdate({ updateId: 7005, text: '' })],
    ['无 text/caption', () => makeGroupUpdate({ updateId: 7006 })],
    ['不含关键字', () => makeGroupUpdate({ updateId: 7007, text: '今天天气不错' })],
    [
      'edited_message 且 WATCH_EDITS=false',
      () => makeGroupUpdate({ updateId: 7008, kind: 'edited_message', text: 'DNS泄露' }),
    ],
  ];

  for (const [name, build] of scenarios) {
    const ctx = setup(t);
    await deliver(ctx, build());
    assert.equal(ctx.stub.calls.length, 0, `${name} 必须零 fetch 调用，实际：${JSON.stringify(ctx.stub.calls)}`);
    assert.equal(ctx.db.__violations.size, 0, `${name} 不得写 D1`);
  }
});

test('过滤：bot 自身消息不处理（不做管理动作）', async (t) => {
  const ctx = setup(t);
  await deliver(
    ctx,
    makeGroupUpdate({
      updateId: 7100,
      from: { id: BOT_ID, is_bot: false, first_name: 'Killer' },
      text: 'DNS泄露',
    }),
  );

  assert.deepEqual(ctx.stub.actionCalls(), [], 'bot 不能把自己禁言');
  assert.equal(ctx.db.__violations.size, 0);
});

test('WATCH_EDITS=true 时 edited_message 会被处理', async (t) => {
  const ctx = setup(t, { env: { WATCH_EDITS: 'true' } });

  await deliver(ctx, makeGroupUpdate({ updateId: 7200, messageId: 720, kind: 'edited_message', text: 'DNS泄露' }));

  assert.equal(ctx.stub.count('restrictChatMember'), 1);
  assert.equal(ctx.stub.last('sendMessage').text, notice(1));
});

// ------------------------------------------------ 11. webhook 端到端

test('webhook 端到端：合法 update 返回 200 且真的执行了管理动作', async (t) => {
  const ctx = setup(t);

  const request = new Request('https://bot.example.com/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(hit(1)),
  });
  const response = await worker.fetch(request, ctx.env, {});

  assert.equal(response.status, 200);
  assert.equal(ctx.stub.count('restrictChatMember'), 1);
  assert.equal(ctx.stub.last('sendMessage').text, notice(1));
});
