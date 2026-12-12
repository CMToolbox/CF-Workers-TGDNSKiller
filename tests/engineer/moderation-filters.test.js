/**
 * @file moderation.js 过滤与缓存：来源过滤、caption、WATCH_EDITS、权限缓存、脏输入。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadConfig } from '../../src/config.js';
import { handleUpdate, invalidatePermissionCache } from '../../src/moderation.js';
import { createFakeDb, createTelegramStub, silenceConsole } from './helpers/harness.mjs';
import { OWNER_ID, actionMethods, makeCtx, messageUpdate } from './helpers/fixtures.mjs';

test('媒体消息用 caption 命中', async () => {
  const ctx = makeCtx();
  const chatId = -103009;
  const restore = silenceConsole();
  try {
    const update = messageUpdate(17, null, {
      caption: '图片说明 DNS泄露',
      photo: [{ file_id: 'x' }],
      chat: { id: chatId, type: 'supergroup' },
    });
    await handleUpdate(update, ctx.env, ctx.cfg);
    assert.equal(ctx.stub.payloads('sendMessage').length, 1);
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('不命中 / 非法来源的消息零 API 调用', async () => {
  const ctx = makeCtx();
  const restore = silenceConsole();
  try {
    const cases = [
      messageUpdate(20, '大家好，这是普通消息'),
      messageUpdate(21, 'DNS泄露', { from: { id: 5, is_bot: true, first_name: 'bot' } }),
      messageUpdate(22, 'DNS泄露', { chat: { id: 42, type: 'private' } }),
      messageUpdate(23, 'DNS泄露', { chat: { id: 43, type: 'channel' } }),
      messageUpdate(24, 'DNS泄露', { sender_chat: { id: -1001234567890 } }),
      messageUpdate(25, 'DNS泄露', { from: undefined }),
      messageUpdate(26, null),
      { update_id: 27, message: undefined },
    ];
    for (const update of cases) await handleUpdate(update, ctx.env, ctx.cfg);
    assert.equal(ctx.stub.calls.length, 0, `不应产生任何 API 调用，实际：${ctx.stub.calls.map((c) => c.method)}`);
    assert.equal(ctx.env.DB.__violations.size, 0);
  } finally {
    restore();
    ctx.stub.restore();
  }
});

test('bot 自己发的消息不处理', async () => {
  const ctx = makeCtx();
  const restore = silenceConsole();
  try {
    const update = messageUpdate(28, 'DNS泄露', { from: { id: ctx.stub.state.botId, is_bot: false, first_name: 'Killer' } });
    await handleUpdate(update, ctx.env, ctx.cfg);
    assert.deepEqual(actionMethods(ctx.stub), []);
  } finally {
    restore();
    ctx.stub.restore();
  }
});

test('WATCH_EDITS 控制 edited_message 是否处理', async () => {
  const chatId = -103010;
  const restore = silenceConsole();
  const editedUpdate = (updateId) => ({
    update_id: updateId,
    edited_message: {
      message_id: updateId,
      from: { id: OWNER_ID, is_bot: false, first_name: 'W' },
      chat: { id: chatId, type: 'supergroup' },
      text: 'DNS泄露',
    },
  });

  const offCtx = makeCtx();
  try {
    await handleUpdate(editedUpdate(30), offCtx.env, offCtx.cfg);
    assert.deepEqual(actionMethods(offCtx.stub), [], 'WATCH_EDITS=false 时忽略编辑');
  } finally {
    offCtx.stub.restore();
    invalidatePermissionCache(chatId);
  }

  const onCtx = makeCtx({ envOverrides: { WATCH_EDITS: 'true' } });
  try {
    await handleUpdate(editedUpdate(31), onCtx.env, onCtx.cfg);
    assert.deepEqual(actionMethods(onCtx.stub), ['deleteMessage', 'restrictChatMember', 'sendMessage']);
  } finally {
    restore();
    onCtx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('自定义 KEYWORD_LABEL 进入病因文案', async () => {
  const ctx = makeCtx({ envOverrides: { KEYWORD_LABEL: '乱设DNS', NOTICE_TEMPLATE: '{user} 因{reason}犯病' } });
  const chatId = -103011;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(32, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.equal(ctx.stub.payloads('sendMessage')[0].text, `<a href="tg://user?id=${OWNER_ID}">Alice Wu</a> 因乱设DNS犯病`);
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('权限检查结果按 chat 缓存，TTL 内不重复查询', async () => {
  const ctx = makeCtx({ envOverrides: { PERM_CACHE_TTL: '60' } });
  const chatId = -103012;
  const restore = silenceConsole();
  const botChecks = () =>
    ctx.stub.payloads('getChatMember').filter((p) => Number(p.user_id) === ctx.stub.state.botId).length;
  try {
    await handleUpdate(messageUpdate(60, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.equal(botChecks(), 1);
    await handleUpdate(messageUpdate(61, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.equal(botChecks(), 1, 'TTL 内不再查询 bot 自身权限');
    assert.equal(ctx.stub.payloads('sendMessage').length, 2, '业务仍正常执行两次');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('my_chat_member 让权限缓存失效且不抛异常', async () => {
  const ctx = makeCtx({ envOverrides: { PERM_CACHE_TTL: '600' } });
  const chatId = -103013;
  const restore = silenceConsole();
  try {
    await handleUpdate(messageUpdate(70, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    const before = ctx.stub.payloads('getChatMember').length;

    await handleUpdate(
      {
        update_id: 71,
        my_chat_member: {
          chat: { id: chatId, type: 'supergroup' },
          from: { id: OWNER_ID },
          new_chat_member: { user: { id: ctx.stub.state.botId }, status: 'administrator' },
        },
      },
      ctx.env,
      ctx.cfg,
    );

    await handleUpdate(messageUpdate(72, 'DNS泄露', { chat: { id: chatId, type: 'supergroup' } }), ctx.env, ctx.cfg);
    assert.ok(ctx.stub.payloads('getChatMember').length > before, '缓存已失效，重新查询权限');
  } finally {
    restore();
    ctx.stub.restore();
    invalidatePermissionCache(chatId);
  }
});

test('缺 BOT_TOKEN 或 D1 绑定时安全返回', async () => {
  const restore = silenceConsole();
  const stub = createTelegramStub();
  try {
    await handleUpdate(messageUpdate(80, 'DNS泄露'), { DB: createFakeDb() }, loadConfig({}));
    assert.equal(stub.calls.length, 0, '缺 token 不动作');

    await handleUpdate(messageUpdate(81, 'DNS泄露'), { BOT_TOKEN: 'T:NO_DB' }, loadConfig({ BOT_TOKEN: 'T:NO_DB' }));
    assert.equal(stub.calls.length, 0, '缺 DB 绑定不动作');
  } finally {
    restore();
    stub.restore();
  }
});

test('异常 update 结构不会让 handleUpdate 抛出', async () => {
  const restore = silenceConsole();
  const ctx = makeCtx();
  try {
    for (const bad of [null, undefined, 42, 'x', {}, { update_id: 1 }]) {
      await handleUpdate(bad, ctx.env, ctx.cfg);
    }
    assert.equal(ctx.stub.calls.length, 0);
  } finally {
    restore();
    ctx.stub.restore();
  }
});
