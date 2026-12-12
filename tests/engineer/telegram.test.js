/**
 * @file telegram.js：call() 错误标准化、429 重试、getBotId 缓存、权限与禁言 payload。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { TelegramError, call, getBotId, tryDeleteMessage, tryRestrictMember } from '../../src/telegram.js';
import { createTelegramStub, silenceConsole } from './helpers/harness.mjs';

test('call 成功时返回 result', async () => {
  const stub = createTelegramStub();
  try {
    const me = await call('T:1', 'getMe', {});
    assert.equal(me.id, stub.state.botId);
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].method, 'getMe');
  } finally {
    stub.restore();
  }
});

test('call 失败时抛 TelegramError 并保留 error_code', async () => {
  const stub = createTelegramStub({ failRestrict: true });
  try {
    await assert.rejects(() => call('T:2', 'restrictChatMember', { chat_id: -1, user_id: 2 }), (err) => {
      assert.ok(err instanceof TelegramError);
      assert.equal(err.method, 'restrictChatMember');
      assert.equal(err.code, 400);
      assert.match(err.description, /not enough rights/);
      return true;
    });
  } finally {
    stub.restore();
  }
});

test('call 在 429 且 retry_after <= 3 时重试一次', async () => {
  const stub = createTelegramStub({ retryAfterOnce: 1 });
  try {
    const started = Date.now();
    const result = await call('T:3', 'getMe', {});
    assert.equal(result.id, stub.state.botId);
    assert.equal(stub.calls.filter((c) => c.method === 'getMe').length, 2, '共两次：429 一次 + 成功一次');
    assert.ok(Date.now() - started >= 900, '确实等待了 retry_after');
  } finally {
    stub.restore();
  }
});

test('call 的网络异常也被包装成 TelegramError', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('boom');
  };
  try {
    await assert.rejects(() => call('T:4', 'getMe', {}), (err) => {
      assert.ok(err instanceof TelegramError);
      assert.equal(err.code, 0);
      assert.match(err.description, /network error/);
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test('getBotId 缓存 getMe 结果', async () => {
  const stub = createTelegramStub();
  try {
    const first = await getBotId('CACHE:TOKEN');
    const second = await getBotId('CACHE:TOKEN');
    assert.equal(first, stub.state.botId);
    assert.equal(second, first);
    assert.equal(stub.calls.filter((c) => c.method === 'getMe').length, 1, '同一 token 只调一次 getMe');
  } finally {
    stub.restore();
  }
});

test('getBotId 缺 token 时抛错', async () => {
  await assert.rejects(() => getBotId(''), /missing BOT_TOKEN/);
});

test('tryDeleteMessage 失败只返回 false 不抛错', async () => {
  const stub = createTelegramStub({ failDelete: true });
  const restore = silenceConsole();
  try {
    assert.equal(await tryDeleteMessage('T:5', -1, 10), false);
    assert.equal(stub.payloads('deleteMessage').length, 1);
  } finally {
    restore();
    stub.restore();
  }
});

test('tryRestrictMember 原样送出绝对 until_date + 14 项权限全 false', async () => {
  const stub = createTelegramStub();
  try {
    // until_date 由调用方算好（含当日截断），这一层不再做任何时间推算。
    const untilTs = 1743519599;
    assert.equal(await tryRestrictMember('T:6', -100, 42, untilTs), true);
    const payload = stub.payloads('restrictChatMember')[0];
    assert.equal(payload.chat_id, -100);
    assert.equal(payload.user_id, 42);
    assert.equal(payload.until_date, untilTs);
    assert.equal(payload.use_independent_chat_permissions, true);
    assert.equal(Object.keys(payload.permissions).length, 14);
    assert.ok(Object.values(payload.permissions).every((v) => v === false));
    assert.equal(payload.permissions.can_send_media_messages, undefined, '不得使用旧字段');
  } finally {
    stub.restore();
  }
});

test('tryRestrictMember 失败返回 false 不抛错', async () => {
  const stub = createTelegramStub({ failRestrict: true });
  const restore = silenceConsole();
  try {
    assert.equal(await tryRestrictMember('T:7', -100, 42, 1743519599), false);
  } finally {
    restore();
    stub.restore();
  }
});
