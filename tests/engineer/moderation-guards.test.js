/**
 * @file moderation.js 守卫：权限判定、调用顺序、幂等、豁免、失败容错。
 *
 * 过滤与缓存类断言在 moderation-filters.test.js；时长规则在 moderation-mute.test.js。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { hasModerationRights, handleUpdate, invalidatePermissionCache } from '../../src/moderation.js';
import { silenceConsole } from './helpers/harness.mjs';
import { THURSDAY_10AM_MS, actionMethods, makeCtx, messageUpdate, noticeAdmin, noticeNormal } from './helpers/fixtures.mjs';

test('hasModerationRights 权限真值表', () => {
  assert.equal(hasModerationRights({ status: 'creator' }), true);
  assert.equal(hasModerationRights({ status: 'administrator', can_delete_messages: true, can_restrict_members: true }), true);
  assert.equal(hasModerationRights({ status: 'administrator', can_delete_messages: true, can_restrict_members: false }), false);
  assert.equal(hasModerationRights({ status: 'administrator', can_delete_messages: false, can_restrict_members: true }), false);
  assert.equal(hasModerationRights({ status: 'member' }), false);
  assert.equal(hasModerationRights({ status: 'left' }), false);
  assert.equal(hasModerationRights(null), false);
  assert.equal(hasModerationRights(undefined), false);
});

test('命中后的调用顺序：删消息 → 禁言 → 提醒', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: THURSDAY_10AM_MS });
  const ctx = makeCtx();
  const chatId = -103001;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(1, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.deepEqual(actionMethods(ctx.stub), ['deleteMessage', 'restrictChatMember', 'sendMessage']);
    const notice = ctx.stub.payloads('sendMessage')[0];
    assert.equal(notice.parse_mode, 'HTML');
    assert.deepEqual(notice.link_preview_options, { is_disabled: true });
    assert.equal(notice.reply_parameters, undefined, '不得引用已删除的消息');
    assert.equal(notice.reply_to_message_id, undefined);
    // 周四 10:00 第 1 次 → 5 分钟 → 10:05 解禁；整段文案逐字比对。
    assert.equal(notice.text, noticeNormal({ courses: 1, minutes: 5, until: '10:05' }));
    assert.match(notice.text, /^👤 <b>患者<\/b>/, '首行是加粗的患者标签');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('同一 update_id 重复投递不会二次禁言', async () => {
  const ctx = makeCtx();
  const chatId = -103002;
  const restore = silenceConsole();
  try {
    const update = messageUpdate(10, 'DNS泄露', { chat: { id: chatId, type: 'group' } });
    await handleUpdate(update, ctx.env, ctx.cfg);
    ctx.stub.calls.length = 0;

    await handleUpdate(update, ctx.env, ctx.cfg);
    assert.equal(ctx.stub.calls.length, 0, '重复 update 直接返回，零 API 调用');
    assert.equal(ctx.env.DB.__violations.size, 1, '违规计数仍为 1');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('bot 无删除/禁言权限时静默退出', async () => {
  const ctx = makeCtx({
    stubOptions: { botMember: { status: 'administrator', can_delete_messages: false, can_restrict_members: true } },
  });
  const chatId = -103003;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(11, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.deepEqual(actionMethods(ctx.stub), [], '不发消息、不删、不禁言');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('bot 被移除出群或 chat 不存在时同样静默', async () => {
  const ctx = makeCtx({ stubOptions: { botMember: { status: 'left' } } });
  const chatId = -103004;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(12, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.deepEqual(actionMethods(ctx.stub), []);
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('目标是群主(creator)：删消息 + 计数 + 提醒，但不禁言', async () => {
  const ctx = makeCtx({ stubOptions: { targetMember: { status: 'creator' } } });
  const chatId = -103005;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(13, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);

    assert.equal(ctx.stub.payloads('deleteMessage').length, 1, '管理员的消息照删');
    assert.equal(ctx.stub.payloads('restrictChatMember').length, 0, '绝不尝试禁言管理员（Telegram 会 400）');
    const notices = ctx.stub.payloads('sendMessage');
    assert.equal(notices.length, 1, '管理员照收提醒');
    // 管理员文案：不写「禁言」，改为「记入病案」+ 本应几个疗程。
    assert.equal(notices[0].text, noticeAdmin({ courses: 1 }));
    assert.match(notices[0].text, /本应1个疗程/);
    assert.equal(ctx.env.DB.__violations.size, 1, '管理员也计数，否则测不出疗效序号');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('目标是管理员(administrator)：同样删消息 + 提醒 + 不禁言', async () => {
  const ctx = makeCtx({ stubOptions: { targetMember: { status: 'administrator' } } });
  const chatId = -103006;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(14, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);

    assert.deepEqual(actionMethods(ctx.stub), ['deleteMessage', 'sendMessage']);
    assert.equal(ctx.stub.payloads('restrictChatMember').length, 0);
    assert.equal(ctx.stub.payloads('sendMessage')[0].text, noticeAdmin({ courses: 1 }));
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('管理员连发 3 条：疗程依次 1 / 2 / 3，始终不禁言', async () => {
  const ctx = makeCtx({ stubOptions: { targetMember: { status: 'administrator' } } });
  const chatId = -103007;
  const restore = silenceConsole();
  try {
    for (const updateId of [15, 16, 17]) {
      await handleUpdate(messageUpdate(updateId, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    }

    const notices = ctx.stub.payloads('sendMessage');
    assert.equal(notices.length, 3);
    ['1', '2', '3'].forEach((n, index) => {
      assert.equal(notices[index].text, noticeAdmin({ courses: [1, 2, 4][index] }), `第 ${index + 1} 次应为 ${[1, 2, 4][index]} 个疗程`);
    });
    assert.equal(ctx.stub.payloads('restrictChatMember').length, 0, '三次都不禁言');
    assert.equal(ctx.stub.payloads('deleteMessage').length, 3, '三次都删消息');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('普通成员照常：删消息 + 禁言 + 提醒 各一次', async () => {
  const ctx = makeCtx({ stubOptions: { targetMember: { status: 'member' } } });
  const chatId = -103008;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(18, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.deepEqual(actionMethods(ctx.stub), ['deleteMessage', 'restrictChatMember', 'sendMessage']);
    assert.equal(ctx.stub.payloads('restrictChatMember').length, 1, '普通成员必须被禁言');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('管理员禁言被 Telegram 拒绝的场景不再发生（不发 restrictChatMember）', async () => {
  // 线上真实故障：群主发命中消息 → 代码走到禁言 → 400 "user is an administrator" → 提醒被吞。
  // 新流程对 privileged 目标直接不发禁言请求，因此那个 400 不可能再出现。
  const ctx = makeCtx({
    stubOptions: { targetMember: { status: 'creator' }, failRestrict: true },
  });
  const chatId = -103009;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(19, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.equal(ctx.stub.payloads('restrictChatMember').length, 0);
    assert.equal(ctx.stub.payloads('sendMessage').length, 1, '提醒没有被瞒下来');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('查不到目标身份时按普通成员处理（宁可尝试禁言）', async () => {
  const ctx = makeCtx({ stubOptions: { targetMember: { status: 'member' } } });
  const chatId = -103010;
  const restore = silenceConsole();
  try {
    // targetMember 无 status 字段，模拟 getChatMember 返回残缺数据。
    ctx.stub.state.targetMember = {};
    await handleUpdate(messageUpdate(20, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.equal(ctx.stub.payloads('restrictChatMember').length, 1);
    assert.equal(ctx.stub.payloads('sendMessage').length, 1);
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('禁言失败时只记日志，不发提醒（避免谎报）', async () => {
  const ctx = makeCtx({ stubOptions: { failRestrict: true } });
  const chatId = -103007;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(15, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.deepEqual(actionMethods(ctx.stub), ['deleteMessage', 'restrictChatMember']);
    assert.equal(ctx.stub.payloads('sendMessage').length, 0);
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('删消息失败仍继续禁言并发提醒', async () => {
  const ctx = makeCtx({ stubOptions: { failDelete: true } });
  const chatId = -103008;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(16, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.deepEqual(actionMethods(ctx.stub), ['deleteMessage', 'restrictChatMember', 'sendMessage']);
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});
