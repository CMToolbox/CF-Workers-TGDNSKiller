/**
 * @file 回归测试：昵称里的 Unicode 双向控制字符（bidi control characters）不得污染消息排版。
 *
 * 线上现场：患者昵称是 `\u2067喵\u2067喵\u2067 \u2067`（U+2067 = RIGHT-TO-LEFT ISOLATE）。
 * 模板本身是 `患者: {user}(<code>{id}</code>)`（名字在前），但 Telegram 客户端按 Unicode
 * 双向算法排版时被这些不可见隔离符翻转，整行看起来变成 `(88999176) 喵喵`。
 * 修复点：渲染统一出口 `escapeHtml` 先剔除 bidi 控制字符再转义。
 *
 * 覆盖四类路径：format 单元（escapeHtml / userMention / renderNotice，含 privileged 管理员文案）、
 * 互动病历名单（renderSessionText）、以及 moderation 端到端发出的 fetch payload。
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { loadConfig } from '../src/config.js';
import {
  DEFAULT_NOTICE_TEMPLATE,
  escapeHtml,
  renderNotice,
  stripBidiControls,
  userMention,
} from '../src/format.js';
import { renderSessionText } from '../src/interaction.js';
import { handleUpdate } from '../src/moderation.js';

import {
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

/** 线上出问题的那个 RLI 字符。 */
const RLI = '\u2067';
/** 线上出问题的原始昵称（每个「喵」前、空格前后各一个 RLI，末尾一个未闭合的 RLI）。 */
const BIDI_NAME = `${RLI}喵${RLI}喵${RLI} ${RLI}`;
/** 清理后应看到的昵称。 */
const CLEAN_NAME = '喵喵';
/** 线上患者 user id。 */
const BIDI_USER_ID = 88999176;
/** 带 bidi 控制符昵称的患者。 */
const BIDI_USER = {
  id: BIDI_USER_ID,
  is_bot: false,
  first_name: BIDI_NAME,
  username: 'miao_miao',
};
/** 全部被清理的 bidi 控制字符（ALM / LRM / RLM / LRE-RLO / LRI-PDI）。 */
const ALL_BIDI = [
  '\u061C', '\u200E', '\u200F',
  '\u202A', '\u202B', '\u202C', '\u202D', '\u202E',
  '\u2066', '\u2067', '\u2068', '\u2069',
];
/** 冻结时间：上海 2026-12-13 10:00（安全时刻，不会触发当日截断）。 */
const NOW_10AM = sec('2026-12-13T02:00:00Z');
/** 出院提示后缀（与 interaction.renderSessionText 同口径）。 */
const DISCHARGED_SUFFIX = '\n\n🏥 <b>患者已出院</b>';

/**
 * 建立一套隔离的端到端测试环境（假 D1 + fetch stub + 冻结时间）。
 * @param {import('node:test').TestContext} t 测试上下文。
 * @param {{stub?: Record<string, unknown>, env?: Record<string, unknown>}} [options] 覆盖项。
 * @returns {{db: any, stub: any, env: any, cfg: any}} 夹具。
 */
function setup(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW_10AM * 1000 });
  t.after(() => t.mock.timers.reset());
  const db = createFakeDb();
  const stub = createTelegramStub(options.stub ?? {});
  t.after(() => stub.restore());
  const env = makeEnv(db, options.env ?? {});
  return { db, stub, env, cfg: loadConfig(env) };
}

// ---------------------------------------------------- 1. escapeHtml / userMention

test('escapeHtml：剥离全部 Unicode 双向控制字符，普通字符原样保留', () => {
  assert.equal(escapeHtml(BIDI_NAME), CLEAN_NAME);
  for (const ch of ALL_BIDI) {
    assert.equal(escapeHtml(`A${ch}B`), 'AB', `应剥离 U+${ch.codePointAt(0).toString(16).toUpperCase()}`);
  }
  // 合法字符不受影响：零宽连接符 ZWJ 不在清理范围
  assert.equal(escapeHtml('a\u200Db'), 'a\u200Db');
  assert.equal(escapeHtml('喵喵'), '喵喵');
  assert.equal(escapeHtml('Alice Wu'), 'Alice Wu');
});

test('escapeHtml：剥离 bidi 后 HTML 转义行为不变（<>&"\' 照旧）', () => {
  assert.equal(escapeHtml(`${RLI}&<>"'\u200E`), '&amp;&lt;&gt;&quot;&#39;');
  assert.equal(escapeHtml(`${RLI}<b>A&B</b>${RLI}`), '&lt;b&gt;A&amp;B&lt;/b&gt;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
});

test('stripBidiControls：只删控制符，其余内容不动（含首尾空白的纯文本场景也一致）', () => {
  assert.equal(stripBidiControls(BIDI_NAME), `${CLEAN_NAME} `);
  assert.equal(stripBidiControls('  keep  '), '  keep  ');
  assert.equal(stripBidiControls(null), '');
});

test('escapeHtml：不会连带剥掉输入本来就有的合法首尾空格（只在原文无首尾空白时才 trim）', () => {
  // 原文本身带首尾空白 → 剔除控制符后原样保留空白
  assert.equal(escapeHtml(` Alice${RLI}`), ' Alice');
  assert.equal(escapeHtml(`${RLI}Alice `), 'Alice ');
  assert.equal(escapeHtml(`  Bob${RLI}  `), '  Bob  ');
  assert.equal(escapeHtml(`\tTom${RLI}\n`), '\tTom\n');
  // 原文首尾没有空白 → 剔除后悬空的空白才被 trim 掉
  assert.equal(escapeHtml(BIDI_NAME), CLEAN_NAME);
  // 完全不含 bidi 控制符的输入逐字节不变（含纯空白串）
  assert.equal(escapeHtml('  keep  '), '  keep  ');
  assert.equal(escapeHtml(' '), ' ');
});

test('userMention：昵称里的 bidi 控制符被剥离，仍走 HTML 转义', () => {
  assert.equal(
    userMention(BIDI_USER_ID, BIDI_NAME),
    `<a href="tg://user?id=${BIDI_USER_ID}">${CLEAN_NAME}</a>`,
  );
  assert.equal(
    userMention(1, `${RLI}<b>A&B "x"${RLI}`),
    '<a href="tg://user?id=1">&lt;b&gt;A&amp;B &quot;x&quot;</a>',
  );
});

// ---------------------------------------------------- 2. renderNotice（含管理员文案）

test('renderNotice：带 U+2067 的昵称不再出现在输出里，患者行仍是「名字( ID )」顺序', () => {
  const text = renderNotice({
    template: DEFAULT_NOTICE_TEMPLATE,
    userId: BIDI_USER_ID,
    name: BIDI_NAME,
    reason: 'DNS泄露',
    courses: 1,
    minutes: 5,
    untilTs: NOW_10AM + 300,
  });
  assert.ok(!text.includes(RLI), `输出不得包含 U+2067：${JSON.stringify(text)}`);
  const patientLine = text.split('\n')[0];
  assert.equal(
    patientLine,
    `👤 <b>患者</b>: <a href="tg://user?id=${BIDI_USER_ID}">${CLEAN_NAME}</a>(<code>${BIDI_USER_ID}</code>)`,
    `患者行顺序必须是 名字 后跟 (ID)：${patientLine}`,
  );
  assert.ok(patientLine.indexOf(CLEAN_NAME) < patientLine.indexOf(`<code>${BIDI_USER_ID}</code>`));
});

test('renderNotice：privileged（管理员/群主）文案路径同样被清理', () => {
  const text = renderNotice({
    template: DEFAULT_NOTICE_TEMPLATE,
    userId: BIDI_USER_ID,
    name: BIDI_NAME,
    reason: `${RLI}DNS泄露${RLI}`,
    courses: 2,
    minutes: 10,
    privileged: true,
    untilTs: NOW_10AM + 600,
  });
  assert.ok(!text.includes(RLI), `管理员文案不得包含 U+2067：${JSON.stringify(text)}`);
  const lines = text.split('\n');
  assert.equal(
    lines[0],
    `👤 <b>患者</b>: <a href="tg://user?id=${BIDI_USER_ID}">${CLEAN_NAME}</a>(<code>${BIDI_USER_ID}</code>)`,
  );
  assert.equal(lines[1], '📋 <b>确诊</b>: 急性 <b>DNS泄露</b> 综合征');
  assert.ok(lines[2].includes('记入病案，免予禁言'), '管理员仍走免禁言文案');
});

// ---------------------------------------------------- 3. 互动病历名单

test('renderSessionText：名单里带 bidi 控制符的参与者昵称渲染后不含控制符', () => {
  const text = renderSessionText({
    baseText: `👤 <b>患者</b>: <a href="tg://user?id=${BIDI_USER_ID}">${CLEAN_NAME}</a>(<code>${BIDI_USER_ID}</code>)`,
    actions: [
      { user_id: 1001, action: 'dose', user_name: `${RLI}Bob${RLI} Li`, username: 'bob' },
      { user_id: 1002, action: 'discharge', user_name: `\u200E${RLI}Carol\u202E`, username: 'carol' },
    ],
  });
  assert.ok(!/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/.test(text), `渲染结果残留控制符：${JSON.stringify(text)}`);
  assert.ok(text.includes(`🩺 <b>专家会诊</b>: ${userMention(1001, 'Bob Li')}`), `专家会诊名单异常：${text}`);
  assert.ok(text.includes(`🏠 <b>患者家属</b>: ${userMention(1002, 'Carol')}`), `患者家属名单异常：${text}`);
});

test('renderSessionText：存量 base_text 已被烘焙进 bidi 控制符时，刷新/关闭重渲染会自愈且保留原 HTML', () => {
  // 模拟线上那张历史卡片的 base_text（模板正确，但患者昵称里带着 U+2067）
  const legacyBase = [
    `👤 <b>患者</b>: <a href="tg://user?id=${BIDI_USER_ID}">${BIDI_NAME}</a>(<code>${BIDI_USER_ID}</code>)`,
    '📋 <b>确诊</b>: 急性 <b>DNS泄露</b> 综合征',
    '💊 <b>医嘱</b>: 禁言1个疗程',
    '⏱ <b>疗程</b>: 5分钟（10:05 自动出院）',
  ].join('\n');

  const refreshed = renderSessionText({
    baseText: legacyBase,
    actions: [],
    discharged: true,
    untilTs: NOW_10AM + 300,
  });

  assert.ok(
    !/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/.test(refreshed),
    `存量病历重渲染仍残留控制符：${JSON.stringify(refreshed)}`,
  );
  // 正文结构、HTML 标签、换行与“患者已出院”后缀都保持不变（只剔控制符，不 trim 正文）
  const expectedBase = legacyBase.replace(BIDI_NAME, `${CLEAN_NAME} `);
  assert.equal(refreshed, `${expectedBase}${DISCHARGED_SUFFIX}`);

  // 非 discharged 的按钮刷新路径同样自愈（并且疗程算式替换照旧工作）
  const refreshedActive = renderSessionText({ baseText: legacyBase, actions: [], untilTs: NOW_10AM + 300 });
  assert.ok(
    !/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/.test(refreshedActive),
    `存量病历按钮刷新仍残留控制符：${JSON.stringify(refreshedActive)}`,
  );
  assert.ok(refreshedActive.includes('⏱ <b>疗程</b>: 5分钟（10:05 自动出院）'), `疗程行被破坏：${refreshedActive}`);
});

// ---------------------------------------------------- 4. 端到端：真正发出去的 payload

test('端到端（普通成员）：命中后发出的病历消息不含 U+2067，患者行名字在前', async (t) => {
  const ctx = setup(t, {
    stub: { botMember: { status: 'administrator', can_delete_messages: true, can_restrict_members: true }, targetMember: { status: 'member' } },
  });

  await handleUpdate(
    makeGroupUpdate({ updateId: 9101, messageId: 601, text: 'DNS泄露', from: BIDI_USER }),
    ctx.env,
    ctx.cfg,
  );

  const sent = ctx.stub.last('sendMessage');
  assert.ok(sent !== undefined && sent !== null, '应发出患者提醒');
  assert.ok(!sent.text.includes(RLI), `消息文本不得包含 U+2067：${JSON.stringify(sent.text)}`);
  assert.equal(
    sent.text.split('\n')[0],
    `👤 <b>患者</b>: <a href="tg://user?id=${BIDI_USER_ID}">${CLEAN_NAME}</a>(<code>${BIDI_USER_ID}</code>)`,
  );
  assert.equal(ctx.stub.count('restrictChatMember'), 1, '普通成员照常禁言');

  // 互动病历的 base_text 也会存库：存储的原文同样不含控制符（重新编辑时不会把问题带回来）。
  const sessions = [...ctx.db.__muteSessions.values()];
  assert.equal(sessions.length, 1, '普通成员命中后应建一张互动病历');
  for (const session of sessions) {
    assert.ok(!String(session.base_text).includes(RLI), `base_text 不得残留 U+2067：${session.base_text}`);
  }
});

test('端到端（管理员/群主）：免禁言通知路径同样剥离 bidi 控制符', async (t) => {
  const ctx = setup(t, {
    stub: { botMember: { status: 'creator' }, targetMember: { status: 'administrator' } },
  });

  await handleUpdate(
    makeGroupUpdate({ updateId: 9102, messageId: 602, text: 'DNS泄露', from: BIDI_USER }),
    ctx.env,
    ctx.cfg,
  );

  const sent = ctx.stub.last('sendMessage');
  assert.ok(sent !== undefined && sent !== null, '应发出管理员提醒');
  assert.ok(!sent.text.includes(RLI), `管理员消息不得包含 U+2067：${JSON.stringify(sent.text)}`);
  assert.equal(
    sent.text.split('\n')[0],
    `👤 <b>患者</b>: <a href="tg://user?id=${BIDI_USER_ID}">${CLEAN_NAME}</a>(<code>${BIDI_USER_ID}</code>)`,
  );
  assert.ok(sent.text.includes('记入病案，免予禁言'), '管理员仍是免禁言文案');
  assert.equal(ctx.stub.count('restrictChatMember'), 0, '管理员不得被尝试禁言');
});
