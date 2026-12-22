/**
 * @file 浏览器快捷注册路由：GET /<ADMIN> 一键 setWebhook。
 *
 * 这是“路径即密码”的入口，所以除了正常流程，重点断言三件事：
 * 口令不对不触发任何 API、ADMIN 为空时路由不存在、页面绝不回显口令与 token。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createFakeDb, createTelegramStub, silenceConsole } from './helpers/harness.mjs';
import { callWorker } from './helpers/fixtures.mjs';
import { isReservedTarget, quickRegisterTarget } from '../../src/webhooksetup.js';

/** 测试用口令（纯数字，最贴近真实用法）。 */
const ADMIN_VALUE = '123456';

/**
 * 组装带 ADMIN 的环境。
 * @param {Record<string, unknown>} [overrides] 覆盖项。
 * @returns {Record<string, unknown>} env。
 */
function makeEnv(overrides = {}) {
  return { DB: createFakeDb(), BOT_TOKEN: 'T:QUICK', ADMIN: ADMIN_VALUE, ...overrides };
}

test('quickRegisterTarget 只接受单段路径', () => {
  assert.equal(quickRegisterTarget('/123456'), '123456');
  assert.equal(quickRegisterTarget('/123456/'), '123456');
  assert.equal(quickRegisterTarget('///123456///'), '123456');
  assert.equal(quickRegisterTarget('/a%20b'), 'a b', '百分号编码会被解码后比较');
  assert.equal(quickRegisterTarget('/'), null);
  assert.equal(quickRegisterTarget(''), null);
  assert.equal(quickRegisterTarget('/123456/sub'), null, '多段路径不当作口令');
  assert.equal(quickRegisterTarget('/admin/me'), null);
  assert.equal(quickRegisterTarget('/%E0%A4%A'), '%E0%A4%A', '非法编码回退为原样文本（仅去掉首尾斜杠），不抛异常');
});

test('isReservedTarget 拒绝遮蔽既有路由的口令', () => {
  assert.equal(isReservedTarget('admin'), true);
  assert.equal(isReservedTarget('HEALTHZ'), true);
  assert.equal(isReservedTarget('webhook'), true);
  assert.equal(isReservedTarget('tg'), true);
  assert.equal(isReservedTarget('123456'), false);
});

test('GET /<ADMIN> 触发 setWebhook 并返回 HTML 结果页', async () => {
  const stub = createTelegramStub();
  const restore = silenceConsole();
  try {
    const res = await callWorker(`/${ADMIN_VALUE}`, makeEnv());
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/, '浏览器直访，必须回 HTML 而不是裸 JSON');

    const html = await res.text();
    assert.match(html, /注册成功/);
    assert.match(html, /Webhook 注册/);

    const setWebhook = stub.payloads('setWebhook');
    assert.equal(setWebhook.length, 1, '确实调用了 setWebhook');
    assert.deepEqual(setWebhook[0].allowed_updates, ['message', 'edited_message', 'my_chat_member', 'callback_query']);
    assert.equal(setWebhook[0].url, 'https://worker.example.com/', '默认注册当前 origin');
    assert.equal(stub.payloads('getWebhookInfo').length, 1, '成功后顺手查一次 info 做回显');
  } finally {
    restore();
    stub.restore();
  }
});

test('快捷注册会带上 secret_token 且支持 ?url= 覆盖', async () => {
  const stub = createTelegramStub();
  const restore = silenceConsole();
  try {
    const res = await callWorker(
      `/${ADMIN_VALUE}?url=https://custom.example/hook`,
      makeEnv({ WEBHOOK_SECRET: 'whsec' }),
    );
    assert.equal(res.status, 200);
    const payload = stub.payloads('setWebhook')[0];
    assert.equal(payload.url, 'https://custom.example/hook');
    assert.equal(payload.secret_token, 'whsec');
    assert.match(await res.text(), /custom\.example\/hook/);
  } finally {
    restore();
    stub.restore();
  }
});

test('口令不匹配：404 且不产生任何 API 调用', async () => {
  const stub = createTelegramStub();
  const restore = silenceConsole();
  try {
    const res = await callWorker('/654321', makeEnv());
    assert.equal(res.status, 404);
    assert.equal(stub.calls.length, 0, '错误口令绝不能触发 setWebhook');
    assert.deepEqual(await res.json(), { ok: false, error: 'not_found' });
  } finally {
    restore();
    stub.restore();
  }
});

test('ADMIN 为空时 /<任意口令> 都是 404', async () => {
  const stub = createTelegramStub();
  const restore = silenceConsole();
  try {
    const res = await callWorker(`/${ADMIN_VALUE}`, { DB: createFakeDb(), BOT_TOKEN: 'T:QUICK' });
    assert.equal(res.status, 404);
    assert.equal(stub.calls.length, 0);
  } finally {
    restore();
    stub.restore();
  }
});

test('口令区分大小写', async () => {
  const stub = createTelegramStub();
  const restore = silenceConsole();
  try {
    const res = await callWorker('/ABCdef', makeEnv({ ADMIN: 'ABCdef' }));
    assert.equal(res.status, 200);

    const lower = await callWorker('/abcdef', makeEnv({ ADMIN: 'ABCdef' }));
    assert.equal(lower.status, 404, '大小写不同不算命中');
    assert.equal(stub.payloads('setWebhook').length, 1);
  } finally {
    restore();
    stub.restore();
  }
});

test('ADMIN 取既有路由名时不会遮蔽原路由', async () => {
  const restore = silenceConsole();
  try {
    // ADMIN=healthz 时，/healthz 仍然返回 JSON 探针，而不是注册页。
    const healthz = await callWorker('/healthz', makeEnv({ ADMIN: 'healthz' }));
    assert.equal(healthz.status, 200);
    const body = await healthz.json();
    assert.equal(body.ok, true);
    assert.equal(typeof body.ts, 'number', '/healthz 未被快捷注册抢占');

    // ADMIN=admin 时，/admin/me 仍然走原有 JSON 接口（未授权 → 401）。
    const adminRoute = await callWorker('/admin/me', makeEnv({ ADMIN: 'admin' }));
    assert.equal(adminRoute.status, 401);
  } finally {
    restore();
  }
});

test('页面绝不回显 ADMIN 口令与 BOT_TOKEN', async () => {
  const stub = createTelegramStub();
  const restore = silenceConsole();
  try {
    const res = await callWorker(`/${ADMIN_VALUE}`, makeEnv({ BOT_TOKEN: 'SECRET:TOKEN' }));
    const html = await res.text();
    assert.ok(!html.includes(ADMIN_VALUE), '页面不得出现 ADMIN 口令');
    assert.ok(!html.includes('SECRET:TOKEN'), '页面不得出现 BOT_TOKEN');
    assert.ok(!html.includes('T:QUICK') || !html.includes('SECRET:TOKEN'));
  } finally {
    restore();
    stub.restore();
  }
});

test('setWebhook 失败时页面展示 Telegram 原文且状态 500', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }), { status: 401 });
  const restore = silenceConsole();
  try {
    const res = await callWorker(`/${ADMIN_VALUE}`, makeEnv());
    assert.equal(res.status, 500);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/, '失败也必须是 HTML，不能崩成裸 500');
    const html = await res.text();
    assert.match(html, /注册失败/);
    assert.match(html, /Unauthorized/, '把 Telegram 的 description 原文展示出来便于排查');
  } finally {
    globalThis.fetch = original;
    restore();
  }
});

test('非 https 的 ?url= 被拦下，不会调用 Bot API', async () => {
  const stub = createTelegramStub();
  const restore = silenceConsole();
  try {
    const res = await callWorker(`/${ADMIN_VALUE}?url=http://insecure.example/hook`, makeEnv());
    assert.equal(res.status, 400);
    assert.equal(stub.calls.length, 0);
    assert.match(await res.text(), /https/, '页面提示必须是 https');
  } finally {
    restore();
    stub.restore();
  }
});

test('BOT_TOKEN 缺失时返回 HTML 500 而不是崩溃', async () => {
  const stub = createTelegramStub();
  const restore = silenceConsole();
  try {
    const res = await callWorker(`/${ADMIN_VALUE}`, { DB: createFakeDb(), ADMIN: ADMIN_VALUE });
    assert.equal(res.status, 500);
    assert.match(await res.text(), /BOT_TOKEN 未配置/);
    assert.equal(stub.calls.length, 0);
  } finally {
    restore();
    stub.restore();
  }
});

test('仅允许 GET / POST，其它方法 405', async () => {
  const restore = silenceConsole();
  try {
    const res = await callWorker(`/${ADMIN_VALUE}`, makeEnv(), { method: 'DELETE' });
    assert.equal(res.status, 405);
    assert.match(await res.text(), /GET|POST/);
  } finally {
    restore();
  }
});
