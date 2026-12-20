/**
 * @file 回归测试：关键字默认值同时命中「DNS泄露」与错别字「DNS泄漏」，
 * 且默认提醒文案中显示的病因不得是正则原文 `DNS泄[露漏]`。
 *
 * 独立于既有 integration/unit 用例，覆盖三层：
 *   1) loadConfig 默认值（匹配 + label + 未降级）
 *   2) wrangler.toml [vars] 与代码默认值一致
 *   3) handleUpdate 端到端：含「DNS泄漏」的群消息被删 + 禁言 + 提醒文案显示「DNS泄露」
 *   4) 状态页展示：关键字行可显示正则，病因文案行显示人类可读文案
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { loadConfig } from '../src/config.js';
import { handleUpdate } from '../src/moderation.js';
import { renderStatusPage } from '../src/statuspage.js';

import {
  BOT_TOKEN,
  GROUP_CHAT_ID,
  TARGET_USER,
  captureConsole,
  createFakeDb,
  createTelegramStub,
  makeEnv,
  makeGroupUpdate,
} from './helpers/stubs.js';

/** 解析 wrangler.toml 的 [vars] 段（仅取 KEY = "value" 形式）。 */
function readWranglerVars() {
  const text = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const varsSection = text.split(/^\[vars\]\s*$/m)[1] ?? '';
  /** @type {Record<string, string>} */
  const vars = {};
  for (const match of varsSection.matchAll(/^([A-Z][A-Z0-9_]*)\s*=\s*"([^"]*)"\s*$/gm)) {
    vars[match[1]] = match[2];
  }
  return vars;
}

test('回归：默认配置命中「DNS泄漏」与「DNS泄露」，label 是 DNS泄露 而不是正则原文', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.keyword.source, 'DNS泄[露漏]');
  assert.equal(cfg.keyword.flags, 'i');
  assert.equal(cfg.keyword.degraded, false);
  assert.equal(cfg.keyword.label, 'DNS泄露');

  for (const text of ['DNS泄漏', 'dns泄漏', 'Dns泄漏', 'DNS泄露', 'dns泄露', '今天遇到 DNS泄漏 了']) {
    assert.equal(cfg.keyword.test(text), true, `应命中：${text}`);
  }
  // 不引入“允许中间空格”的额外放宽
  assert.equal(cfg.keyword.test('DNS 泄露'), false);
  assert.equal(cfg.keyword.test('DNS 泄漏'), false);
});

test('回归：wrangler.toml [vars] 的关键字配置与代码默认一致', () => {
  const vars = readWranglerVars();
  assert.equal(vars.KEYWORD_PATTERN, 'DNS泄[露漏]');
  assert.equal(vars.KEYWORD_FLAGS, 'i');
  assert.equal(vars.KEYWORD_LABEL, 'DNS泄露');

  const fromToml = loadConfig(vars);
  const defaults = loadConfig({});
  assert.equal(fromToml.keyword.source, defaults.keyword.source);
  assert.equal(fromToml.keyword.flags, defaults.keyword.flags);
  assert.equal(fromToml.keyword.label, defaults.keyword.label);
  assert.equal(fromToml.keyword.degraded, false);
  assert.equal(fromToml.keyword.test('DNS泄漏'), true);
});

test('回归：端到端「DNS泄漏」群消息触发删除 + 禁言 + 提醒且文案显示 DNS泄露', async () => {
  const logs = captureConsole();
  const stub = createTelegramStub();
  try {
    const db = createFakeDb();
    const env = makeEnv(db);
    // 走代码默认值：不显式传入 wrangler.toml 里的 KEYWORD_* 覆盖。
    delete env.KEYWORD_PATTERN;
    delete env.KEYWORD_LABEL;
    const cfg = loadConfig(env);

    const update = makeGroupUpdate({
      updateId: 991001,
      messageId: 901,
      chatId: GROUP_CHAT_ID,
      text: '提醒：注意 DNS泄漏 风险',
    });
    await handleUpdate(update, env, cfg);

    assert.equal(stub.count('deleteMessage'), 1, '命中错别字也必须删消息');
    assert.equal(stub.count('restrictChatMember'), 1, '普通成员命中应禁言');
    assert.equal(stub.count('sendMessage'), 1, '应发一条患者提醒');

    const restrict = stub.last('restrictChatMember');
    assert.equal(restrict.chat_id, GROUP_CHAT_ID);
    assert.equal(restrict.user_id, TARGET_USER.id);
    assert.equal(restrict.permissions.can_send_messages, false);

    const notice = stub.last('sendMessage').text;
    assert.match(notice, /📋 <b>确诊<\/b>: 急性 <b>DNS泄露<\/b> 综合征/);
    assert.match(notice, /💊 <b>医嘱<\/b>: 禁言1个疗程/);
    assert.ok(!notice.includes('泄[露漏]'), '提醒文案不得把正则原文展示给群成员');
    assert.ok(!notice.includes('\\'), '提醒文案不得出现正则转义残留');
  } finally {
    stub.restore();
    logs.restore();
  }
});

test('回归：状态页显示病因文案 DNS泄露，关键字行显示正则可接受', async () => {
  const logs = captureConsole();
  try {
    const db = createFakeDb();
    const html = await renderStatusPage({ DB: db, BOT_TOKEN: BOT_TOKEN });
    assert.ok(html.includes('<th>病因文案</th><td>DNS泄露</td>'), '状态页病因文案应为 DNS泄露');
    assert.ok(html.includes('<th>关键字</th><td>/DNS泄[露漏]/i</td>'), '状态页关键字行展示归一化后的正则');
    assert.ok(!html.includes(BOT_TOKEN), '状态页不得回显 BOT_TOKEN');
  } finally {
    logs.restore();
  }
});
