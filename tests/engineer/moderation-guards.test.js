/**
 * @file moderation.js 守卫：权限判定、调用顺序、幂等、豁免、失败容错。
 *
 * 过滤与缓存类断言在 moderation-filters.test.js；时长规则在 moderation-mute.test.js。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { hasModerationRights, handleUpdate, invalidatePermissionCache } from '../../src/moderation.js';
import { silenceConsole } from './helpers/harness.mjs';
import { OWNER_ID, actionMethods, makeCtx, messageUpdate } from './helpers/fixtures.mjs';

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

test('命中后的调用顺序：删消息 → 禁言 → 提醒', async () => {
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
    assert.equal(
      notice.text,
      `患者: <a href="tg://user?id=${OWNER_ID}">Alice Wu</a>(<code>${OWNER_ID}</code>)\n因DNS泄露犯病，禁言1个疗程`,
    );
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

test('EXEMPT_ADMINS=true 时目标为管理员则跳过且不计数', async () => {
  const ctx = makeCtx({ stubOptions: { targetMember: { status: 'administrator' } } });
  const chatId = -103005;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(13, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.deepEqual(actionMethods(ctx.stub), []);
    assert.equal(ctx.env.DB.__violations.size, 0, '不计入违规表');
    assert.equal(ctx.env.DB.__handled.size, 1, '去重位在权限/豁免判定之前抢占（防重投重复计费）');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('EXEMPT_ADMINS=false 时管理员同样被处理', async () => {
  const ctx = makeCtx({
    stubOptions: { targetMember: { status: 'administrator' } },
    envOverrides: { EXEMPT_ADMINS: 'false' },
  });
  const chatId = -103006;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(14, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.deepEqual(actionMethods(ctx.stub), ['deleteMessage', 'restrictChatMember', 'sendMessage']);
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
