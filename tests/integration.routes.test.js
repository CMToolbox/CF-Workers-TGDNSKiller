/**
 * @file 集成测试：src/index.js —— 路由与鉴权矩阵（含 /<ADMIN> 快捷自注册）。
 *
 * 覆盖：healthz、状态页不泄漏 token / ADMIN 值、webhook 缺 token / 坏 JSON / secret 校验、
 * /admin/* 的 404 / 401 与正常查询、GET /<ADMIN> 快捷注册 webhook。
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import worker from '../src/index.js';

import {
  BOT_ID,
  BOT_TOKEN,
  captureConsole,
  createFakeDb,
  createTelegramStub,
  makeEnv,
  makeGroupUpdate,
  sec,
} from './helpers/stubs.js';

const logs = captureConsole();
after(() => logs.restore());

/** 固定时刻：上海 2026-12-13 10:00。 */
const NOW = sec('2026-12-13T02:00:00Z');

/** ADMIN 的值（同时用作 /admin/* 的 secret 与 /<ADMIN> 路径段）。 */
const ADMIN = '123456';

/** 错误的 ADMIN 值。 */
const ADMIN_WRONG = '654321';

/** 群 ID（与夹具里的 GROUP_CHAT_ID 一致）。 */
const CHAT_ID = -1001234567890;

/** 期望 setWebhook 携带的 update 类型。 */
const ALLOWED_UPDATES = ['message', 'edited_message', 'my_chat_member', 'callback_query'];

/** 记录哪些测试上下文已经启用过 Date mock（enable 不能重复调用）。 */
const timersStarted = new WeakSet();

/**
 * 建一套路由测试夹具。
 * @param {import('node:test').TestContext} t 测试上下文。
 * @param {Record<string, unknown>} [envOverrides] env 覆盖项。
 * @returns {{db: any, stub: any, env: any}} 夹具。
 */
function setup(t, envOverrides = {}) {
  if (!timersStarted.has(t)) {
    t.mock.timers.enable({ apis: ['Date'], now: NOW * 1000 });
    t.after(() => t.mock.timers.reset());
    timersStarted.add(t);
  }

  const db = createFakeDb();
  const stub = createTelegramStub();
  t.after(() => stub.restore());

  return { db, stub, env: makeEnv(db, envOverrides) };
}

/**
 * 发起一次请求。
 * @param {any} env Worker env。
 * @param {string} path 路径（含查询串）。
 * @param {RequestInit} [init] 请求参数。
 * @returns {Promise<Response>} 响应。
 */
function request(env, path, init = {}) {
  return worker.fetch(new Request(`https://bot.example.com${path}`, init), env, {});
}

/**
 * 构造一个 JSON POST 请求参数。
 * @param {unknown} body 请求体。
 * @param {Record<string, string>} [headers] 额外请求头。
 * @returns {RequestInit} 请求参数。
 */
function jsonPost(body, headers = {}) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

// ------------------------------------------------------------- healthz

test('GET /healthz 返回 200 与 {ok:true}', async (t) => {
  const { env } = setup(t);
  const response = await request(env, '/healthz');

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.ts, 'number');
});

// ------------------------------------------------------------- 状态页

test('GET / 返回 200 状态页，且不泄漏 BOT_TOKEN 与 ADMIN 值', async (t) => {
  const { env } = setup(t, { BOT_TOKEN, ADMIN });

  const response = await request(env, '/');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/html/);

  const html = await response.text();
  assert.ok(html.includes('TGDNSKiller'), '状态页应含产品名');
  assert.ok(!html.includes(BOT_TOKEN), '状态页绝不能出现 BOT_TOKEN 明文');
  assert.ok(!html.includes(BOT_TOKEN.split(':')[1]), 'token 的 secret 段也不得出现');
  assert.ok(!html.includes(ADMIN), 'ADMIN 的值不得出现在状态页');
});

test('GET / 状态页只提示「ADMIN 快捷注册：已启用」，不回显 ADMIN 值', async (t) => {
  const { env } = setup(t, { BOT_TOKEN, ADMIN });

  const html = await (await request(env, '/')).text();
  // 容忍 <span class="ok">已启用</span> 这类包裹，只要求两段文案同时出现。
  assert.ok(html.includes('ADMIN 快捷注册'), `状态页应提示 ADMIN 快捷注册：${html.slice(0, 400)}`);
  assert.ok(html.includes('已启用'), '状态页提示应说明已启用');
  assert.ok(!html.includes(ADMIN), '提示文案里不得带上 ADMIN 的值');
});

test('GET /：ADMIN 为空时不提示快捷注册已启用', async (t) => {
  const { env } = setup(t, { BOT_TOKEN, ADMIN: '' });

  const html = await (await request(env, '/')).text();
  assert.equal(
    /ADMIN 快捷注册[^\n]{0,40}已启用/.test(html),
    false,
    `ADMIN 为空时不应提示已启用：${html.slice(0, 400)}`,
  );
});

// ------------------------------------------------------------- webhook

test('POST /webhook 缺 BOT_TOKEN：500 且 error=missing BOT_TOKEN', async (t) => {
  const { env } = setup(t, { BOT_TOKEN: '' });
  const response = await request(env, '/webhook', jsonPost({ update_id: 1 }));

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { ok: false, error: 'missing BOT_TOKEN' });
});

test('POST /webhook 坏 JSON：200（避免 Telegram 无限重投）', async (t) => {
  const { env } = setup(t, { BOT_TOKEN });
  const response = await request(env, '/webhook', jsonPost('{not-json'));

  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
});

test('POST /webhook：WEBHOOK_SECRET 不符返回 403，相符返回 200', async (t) => {
  const { env, stub } = setup(t, { BOT_TOKEN, WEBHOOK_SECRET: 's3cret-token' });

  const forbidden = await request(env, '/webhook', jsonPost({ update_id: 2 }));
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).ok, false);
  assert.equal(stub.count('getMe'), 0, '鉴权失败不应触发任何 Bot API 调用');

  const okResponse = await request(
    env,
    '/webhook',
    jsonPost({ update_id: 3 }, { 'X-Telegram-Bot-Api-Secret-Token': 's3cret-token' }),
  );
  assert.equal(okResponse.status, 200);
});

test('POST /webhook：合法 update 端到端返回 200 并执行禁言', async (t) => {
  const { env, stub } = setup(t);

  const response = await request(env, '/webhook', jsonPost(makeGroupUpdate({ updateId: 8100, text: 'DNS泄露' })));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(stub.count('restrictChatMember'), 1);
  assert.equal(stub.count('sendMessage'), 1);
});

// ------------------------------------------------------------- admin

test('/admin/*：ADMIN 为空时视为不存在（404）', async (t) => {
  const { env } = setup(t, { BOT_TOKEN, ADMIN: '' });

  const response = await request(env, `/admin/stats?chat_id=${CHAT_ID}`);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).ok, false);
});

test('/admin/*：secret 错误时拒绝（401/403），且不泄漏信息', async (t) => {
  const { env } = setup(t, { BOT_TOKEN, ADMIN });

  const wrongHeader = await request(env, `/admin/stats?chat_id=${CHAT_ID}`, {
    headers: { 'X-Admin-Secret': 'nope' },
  });
  assert.ok([401, 403].includes(wrongHeader.status), `实际状态码 ${wrongHeader.status}`);
  assert.equal((await wrongHeader.json()).ok, false);

  const wrongQuery = await request(env, `/admin/stats?chat_id=${CHAT_ID}&secret=nope`);
  assert.ok([401, 403].includes(wrongQuery.status), `实际状态码 ${wrongQuery.status}`);
});

test('/admin/stats：secret 正确时返回当日统计结构', async (t) => {
  const { env, db } = setup(t, { BOT_TOKEN, ADMIN });

  // 先制造一条违规记录，再查统计
  await request(env, '/webhook', jsonPost(makeGroupUpdate({ updateId: 8200, text: 'DNS泄露' })));

  const response = await request(env, `/admin/stats?chat_id=${CHAT_ID}`, {
    headers: { 'X-Admin-Secret': ADMIN },
  });
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.chat_id, CHAT_ID);
  assert.equal(body.day, '2026-12-13', '默认 day 应为 TZ_NAME 下的本地日');
  assert.equal(body.total, 1);
  assert.equal(body.users, 1);
  assert.ok(Array.isArray(body.items) && body.items.length === 1);
  assert.equal(body.items[0].count, 1);
  assert.equal(db.__rows().length, 1);
});

test('/admin/me：secret 正确时透传 getMe 结果', async (t) => {
  const { env, stub } = setup(t, { BOT_TOKEN, ADMIN });

  const response = await request(env, `/admin/me?secret=${ADMIN}`);

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.result.id, BOT_ID);
  assert.equal(stub.count('getMe'), 1);
});

test('/admin/reset：缺 chat_id/user_id 返回 400', async (t) => {
  const { env } = setup(t, { BOT_TOKEN, ADMIN });

  const response = await request(env, '/admin/reset', { headers: { 'X-Admin-Secret': ADMIN } });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).ok, false);
});

// ------------------------------------------- GET /<ADMIN> 快捷自注册 webhook

test('GET /<ADMIN>：正确值返回 200 HTML，并调用 setWebhook（origin/ + secret_token + allowed_updates）', async (t) => {
  const { env, stub } = setup(t, { BOT_TOKEN, ADMIN, WEBHOOK_SECRET: 's3cret-token' });

  const response = await request(env, `/${ADMIN}`);

  assert.equal(response.status, 200, '正确 ADMIN 值应完成自注册');
  assert.match(response.headers.get('content-type') ?? '', /text\/html/, '自注册响应必须是 HTML，不是 JSON');

  const body = await response.text();
  assert.ok(!body.includes(ADMIN), '响应体不得回显 ADMIN 值');
  assert.ok(!body.includes(BOT_TOKEN), '响应体不得包含 BOT_TOKEN');

  assert.equal(stub.count('setWebhook'), 1, '应恰好调用一次 setWebhook（不多不少）');
  const payload = stub.last('setWebhook');
  assert.equal(payload.url, 'https://bot.example.com/', 'webhook 地址应为当前 origin + /');
  assert.equal(payload.secret_token, 's3cret-token', 'WEBHOOK_SECRET 非空时必须带上 secret_token');
  assert.deepEqual(payload.allowed_updates, ALLOWED_UPDATES);
});

test('GET /<ADMIN>：WEBHOOK_SECRET 为空时不带 secret_token', async (t) => {
  const { env, stub } = setup(t, { BOT_TOKEN, ADMIN });

  const response = await request(env, `/${ADMIN}`);

  assert.equal(response.status, 200);
  const payload = stub.last('setWebhook');
  assert.ok(payload !== null, '应调用 setWebhook');
  assert.equal(payload.secret_token, undefined, '未配置 WEBHOOK_SECRET 时不应传 secret_token');
  assert.deepEqual(payload.allowed_updates, ALLOWED_UPDATES);
});

test('GET /<错误 ADMIN 值>：404 且零 setWebhook', async (t) => {
  const { env, stub } = setup(t, { BOT_TOKEN, ADMIN });

  const response = await request(env, `/${ADMIN_WRONG}`);

  assert.equal(response.status, 404);
  assert.equal(stub.count('setWebhook'), 0, '错误 ADMIN 值绝不能触发注册');
  assert.equal(stub.calls.length, 0, '错误 ADMIN 值不应产生任何 Bot API 调用');
});

test('GET /<ADMIN>：ADMIN 为空时 404 且零 setWebhook', async (t) => {
  const { env, stub } = setup(t, { BOT_TOKEN, ADMIN: '' });

  const response = await request(env, `/${ADMIN}`);

  assert.equal(response.status, 404);
  assert.equal(stub.count('setWebhook'), 0, '未配置 ADMIN 时不得开放自注册');
  assert.equal(stub.calls.length, 0);
});

test('GET /<ADMIN>?url=…：显式 url 覆盖默认 origin', async (t) => {
  const { env, stub } = setup(t, { BOT_TOKEN, ADMIN });

  const response = await request(env, `/${ADMIN}?url=https://example.com/hook`);

  assert.equal(response.status, 200);
  assert.equal(stub.last('setWebhook').url, 'https://example.com/hook', '?url= 应覆盖默认值');
});

test('GET /<ADMIN> 不影响其它路由：/webhook 仍可正常接收 update', async (t) => {
  const { env, stub } = setup(t, { BOT_TOKEN, ADMIN });

  await request(env, `/${ADMIN}`);
  const webhook = await request(env, '/webhook', jsonPost(makeGroupUpdate({ updateId: 8300, text: 'DNS泄露' })));

  assert.equal(webhook.status, 200);
  assert.equal(stub.count('setWebhook'), 1);
  assert.equal(stub.count('restrictChatMember'), 1);
});

test('未知路径返回 404', async (t) => {
  const { env } = setup(t);

  const response = await request(env, '/nope');
  assert.equal(response.status, 404);
  assert.equal((await response.json()).ok, false);
});
