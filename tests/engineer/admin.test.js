/**
 * @file index.js：/admin/* 运维接口鉴权与行为。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createFakeDb, createTelegramStub, silenceConsole } from './helpers/harness.mjs';
import { ADMIN_VALUE, BASE_URL, callAdmin, callWorker } from './helpers/fixtures.mjs';

test('/admin 未配置 ADMIN 时一律 404', async () => {
  const env = { DB: createFakeDb(), BOT_TOKEN: 'T:5' };
  for (const path of ['/admin', '/admin/me', '/admin/stats']) {
    assert.equal((await callWorker(path, env)).status, 404, `${path} 应 404`);
  }
});

test('/admin 鉴权失败返回 401', async () => {
  const env = { DB: createFakeDb(), BOT_TOKEN: 'T:6', ADMIN: ADMIN_VALUE };
  assert.equal((await callWorker('/admin/me', env)).status, 401);
  assert.equal((await callWorker('/admin/me?secret=bad', env)).status, 401);

  const viaQuery = await callWorker(`/admin/me?secret=${ADMIN_VALUE}`, env);
  assert.notEqual(viaQuery.status, 401, '?secret= 也行');
});

test('/admin 需要 token 的动作在缺 BOT_TOKEN 时返回 500', async () => {
  const env = { DB: createFakeDb(), ADMIN: ADMIN_VALUE };
  const res = await callAdmin('/admin/me', env);
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { ok: false, error: 'missing BOT_TOKEN' });
});

test('/admin/me 与 /admin/info 代理 Bot API', async () => {
  const stub = createTelegramStub();
  try {
    const env = { DB: createFakeDb(), BOT_TOKEN: 'T:7', ADMIN: ADMIN_VALUE };
    const me = await callAdmin('/admin/me', env);
    assert.equal(me.status, 200);
    assert.equal((await me.json()).result.id, stub.state.botId);

    const info = await callAdmin('/admin/info', env);
    assert.equal(info.status, 200);
    assert.equal((await info.json()).result.url, 'https://example.com/');
    assert.equal(stub.calls[0].method, 'getMe');
  } finally {
    stub.restore();
  }
});

test('/admin/set 注册 webhook 时带上 secret_token 与 allowed_updates', async () => {
  const stub = createTelegramStub();
  try {
    const env = { DB: createFakeDb(), BOT_TOKEN: 'T:8', ADMIN: ADMIN_VALUE, WEBHOOK_SECRET: 'whsec' };
    const res = await callAdmin('/admin/set', env);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).url, `${BASE_URL}/`);

    const payload = stub.payloads('setWebhook')[0];
    assert.equal(payload.url, `${BASE_URL}/`);
    assert.deepEqual(payload.allowed_updates, ['message', 'edited_message', 'my_chat_member', 'callback_query']);
    assert.equal(payload.secret_token, 'whsec');
  } finally {
    stub.restore();
  }
});

test('/admin/set 支持 ?url= 覆盖并拒绝非 https', async () => {
  const stub = createTelegramStub();
  try {
    const env = { DB: createFakeDb(), BOT_TOKEN: 'T:9', ADMIN: ADMIN_VALUE };
    const ok = await callAdmin('/admin/set?url=https://custom.example/hook', env);
    assert.equal(ok.status, 200);
    assert.equal(stub.payloads('setWebhook')[0].url, 'https://custom.example/hook');
    assert.equal(stub.payloads('setWebhook')[0].secret_token, undefined, '未配置 secret 时不传该字段');

    const bad = await callAdmin('/admin/set?url=http://insecure.example/hook', env);
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { ok: false, error: 'webhook url must be https' });
  } finally {
    stub.restore();
  }
});

test('/admin/del 支持 drop_pending_updates', async () => {
  const stub = createTelegramStub();
  try {
    const env = { DB: createFakeDb(), BOT_TOKEN: 'T:10', ADMIN: ADMIN_VALUE };
    const res = await callAdmin('/admin/del?drop_pending_updates=1', env);
    assert.equal(res.status, 200);
    assert.equal(stub.payloads('deleteWebhook')[0].drop_pending_updates, true);
  } finally {
    stub.restore();
  }
});

test('/admin/stats 校验参数并返回排行', async () => {
  const env = { DB: createFakeDb(), BOT_TOKEN: 'T:11', ADMIN: ADMIN_VALUE };
  const missing = await callAdmin('/admin/stats', env);
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { ok: false, error: 'chat_id required' });

  const res = await callAdmin('/admin/stats?chat_id=-100&day=2025-04-01', env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.chat_id, -100);
  assert.equal(body.day, '2025-04-01');
  assert.equal(body.total, 0);
  assert.deepEqual(body.items, []);
});

test('/admin/stats 未指定 day 时用当前时区日期', async () => {
  const env = { DB: createFakeDb(), BOT_TOKEN: 'T:12', ADMIN: ADMIN_VALUE, TZ_NAME: 'UTC' };
  const body = await (await callAdmin('/admin/stats?chat_id=-100', env)).json();
  assert.match(body.day, /^\d{4}-\d{2}-\d{2}$/);
});

test('/admin/reset 需要 chat_id 与 user_id', async () => {
  const env = { DB: createFakeDb(), BOT_TOKEN: 'T:13', ADMIN: ADMIN_VALUE };
  const missing = await callAdmin('/admin/reset?chat_id=-100', env);
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { ok: false, error: 'chat_id and user_id required' });

  const res = await callAdmin('/admin/reset?chat_id=-100&user_id=7', env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.day, 'all');
  assert.equal(body.deleted, 0);
});

test('/admin 未知动作返回 404', async () => {
  const env = { DB: createFakeDb(), BOT_TOKEN: 'T:14', ADMIN: ADMIN_VALUE };
  const res = await callAdmin('/admin/dance', env);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'unknown_admin_action');
});

test('/admin 的 Bot API 失败被转成 502 而不是 500', async () => {
  const restore = silenceConsole();
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }), { status: 401 });
  try {
    const env = { DB: createFakeDb(), BOT_TOKEN: 'T:15', ADMIN: ADMIN_VALUE };
    const res = await callAdmin('/admin/me', env);
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /Unauthorized/);
  } finally {
    globalThis.fetch = original;
    restore();
  }
});

test('/admin 的 D1 异常被转成 502 JSON', async () => {
  const restore = silenceConsole();
  try {
    const env = {
      DB: {
        prepare: () => ({
          bind: () => ({
            all: async () => {
              throw new Error('d1 exploded');
            },
            first: async () => {
              throw new Error('d1 exploded');
            },
          }),
        }),
      },
      BOT_TOKEN: 'T:16',
      ADMIN: ADMIN_VALUE,
    };
    const res = await callAdmin('/admin/stats?chat_id=-100', env);
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /d1 exploded/);
  } finally {
    restore();
  }
});
