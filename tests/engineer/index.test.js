/**
 * @file index.js：公开路由（healthz / 状态页 / webhook）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createFakeDb, createTelegramStub, silenceConsole } from './helpers/harness.mjs';
import { callWorker } from './helpers/fixtures.mjs';

test('GET /healthz 返回存活探针', async () => {
  const res = await callWorker('/healthz', {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.ts, 'number');
  assert.ok(Math.abs(body.ts - Math.floor(Date.now() / 1000)) < 5);
});

test('GET /healthz/ 尾斜杠等价', async () => {
  assert.equal((await callWorker('/healthz/', {})).status, 200);
});

test('GET / 返回状态页且不泄漏 token / secret', async () => {
  const res = await callWorker('/', { DB: createFakeDb(), BOT_TOKEN: 'SECRET:TOKEN', ADMIN: 's3cret' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/html/);
  const body = await res.text();
  assert.match(body, /<title>TGDNSKiller<\/title>/);
  assert.match(body, /在线/);
  assert.match(body, /DNS泄露/);
  assert.match(body, /Asia\/Shanghai/);
  assert.match(body, /每次翻倍/, '状态页展示新时长规则');
  assert.match(body, /23:59:59/, '状态页写明当日截断');
  assert.ok(!body.includes('SECRET:TOKEN'), '状态页不得出现 BOT_TOKEN');
  assert.ok(!body.includes('s3cret'), '状态页不得出现 admin secret');
});

test('状态页反映自定义 BASE_MUTE_MINUTES', async () => {
  const res = await callWorker('/', { DB: createFakeDb(), BOT_TOKEN: 'T', BASE_MUTE_MINUTES: '3', MUTE_MAX_MINUTES: '120' });
  const body = await res.text();
  assert.match(body, /3分钟起每次翻倍/);
  assert.match(body, /单次上限120分钟/);
});

test('状态页在 D1 不可用与缺 token 时仍能渲染', async () => {
  const restore = silenceConsole();
  try {
    const res = await callWorker('/', {});
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /不可用/);
    assert.match(body, /未配置/);
  } finally {
    restore();
  }
});

test('webhook 缺 BOT_TOKEN 返回 500 JSON', async () => {
  const res = await callWorker('/webhook', { DB: createFakeDb() }, { method: 'POST', body: '{}' });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { ok: false, error: 'missing BOT_TOKEN' });
});

test('webhook secret 不匹配或缺失返回 403', async () => {
  const env = { DB: createFakeDb(), BOT_TOKEN: 'T:1', WEBHOOK_SECRET: 'right' };
  const wrong = await callWorker('/webhook', env, {
    method: 'POST',
    body: '{}',
    headers: { 'X-Telegram-Bot-Api-Secret-Token': 'wrong' },
  });
  assert.equal(wrong.status, 403);
  assert.equal((await callWorker('/webhook', env, { method: 'POST', body: '{}' })).status, 403);
});

test('webhook secret 匹配时正常处理并返回 200', async () => {
  const stub = createTelegramStub();
  const restore = silenceConsole();
  try {
    const env = { DB: createFakeDb(), BOT_TOKEN: 'T:2', WEBHOOK_SECRET: 'right', PERM_CACHE_TTL: '0' };
    const update = {
      update_id: 1,
      message: {
        message_id: 1,
        from: { id: 555, is_bot: false, first_name: 'W' },
        chat: { id: -100, type: 'supergroup' },
        text: 'DNS泄露',
      },
    };
    const res = await callWorker('/webhook', env, {
      method: 'POST',
      body: JSON.stringify(update),
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'right' },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(stub.payloads('sendMessage').length, 1, '业务确实执行了');
  } finally {
    restore();
    stub.restore();
  }
});

test('坏 JSON 不触发重投，返回 200', async () => {
  const res = await callWorker('/tg', { DB: createFakeDb(), BOT_TOKEN: 'T:3' }, { method: 'POST', body: 'not-json' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, skipped: 'invalid_json' });
});

test('POST / 、/webhook、/tg 三个入口等价', async () => {
  const env = { DB: createFakeDb(), BOT_TOKEN: 'T:4' };
  for (const path of ['/', '/webhook', '/tg']) {
    const res = await callWorker(path, env, { method: 'POST', body: JSON.stringify({ update_id: 1 }) });
    assert.equal(res.status, 200, `${path} 应返回 200`);
  }
});

test('路径归一化：尾斜杠与大小写都不影响路由', async () => {
  const env = { DB: createFakeDb(), BOT_TOKEN: 'T:6' };
  for (const path of ['/webhook/', '/WebHook', '/tg/']) {
    const res = await callWorker(path, env, { method: 'POST', body: JSON.stringify({ update_id: 2 }) });
    assert.equal(res.status, 200, `${path} 应等价于 /webhook`);
  }
  assert.equal((await callWorker('/HEALTHZ', {})).status, 200);
});

test('GET /webhook 返回 405，未知路径 404', async () => {
  assert.equal((await callWorker('/webhook', {})).status, 405);
  const notFound = await callWorker('/nope', {});
  assert.equal(notFound.status, 404);
  assert.deepEqual(await notFound.json(), { ok: false, error: 'not_found' });
});

test('webhook 处理内部异常时仍返回 200', async () => {
  const restore = silenceConsole();
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
  try {
    const env = {
      DB: {
        prepare: () => ({
          bind: () => ({
            run: async () => {
              throw new Error('d1 down');
            },
            first: async () => {
              throw new Error('d1 down');
            },
          }),
        }),
      },
      BOT_TOKEN: 'T:5',
    };
    const update = {
      update_id: 9,
      message: { message_id: 1, from: { id: 5, is_bot: false, first_name: 'W' }, chat: { id: -1, type: 'group' }, text: 'DNS泄露' },
    };
    const res = await callWorker('/webhook', env, { method: 'POST', body: JSON.stringify(update) });
    assert.equal(res.status, 200, 'DB/网络异常也不能回 5xx，否则 Telegram 会无限重投');
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    globalThis.fetch = original;
    restore();
  }
});
