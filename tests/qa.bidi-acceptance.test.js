/**
 * @file QA 独立验收：Unicode 双向控制符（bidi controls）清理是否闭合线上病历卡片错序问题。
 *
 * 与工程师的 `regression.bidi-control.test.js` 相互独立，重点补三类盲区：
 * 1) 全量 12 个 bidi 控制符走完整渲染链（renderNotice / userMention / reason），
 *    同时确认 ZWJ / ZWSP / ZWNJ / VS16 / NBSP 等合法不可见字符不被误删；
 * 2) 端到端数据面：发出去的 payload 干净，但落库的取证字段（violations.user_name）保留原值；
 * 3) 存量数据自愈：`mute_sessions.base_text` 里已烘焙 bidi 控制符时，刷新/关闭重渲染同样剥离干净；
 * 4) 边界语义：带 bidi 的输入不得连带 trim 掉合法的首尾空格。
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { loadConfig } from '../src/config.js';
import {
  DEFAULT_NOTICE_TEMPLATE,
  escapeHtml,
  renderNotice,
  userMention,
} from '../src/format.js';
import { renderSessionText } from '../src/interaction.js';
import { handleUpdate } from '../src/moderation.js';
import { renderRegisterPage } from '../src/webhooksetup.js';

import {
  GROUP_CHAT_ID,
  captureConsole,
  createFakeDb,
  createTelegramStub,
  makeEnv,
  makeGroupUpdate,
  sec,
} from './helpers/stubs.js';

const logs = captureConsole();
after(() => logs.restore());

/** 全部应被剔除的双向控制字符（ALM / LRM / RLM / LRE–RLO / LRI–PDI）。 */
const ALL_BIDI = [
  '\u061C', '\u200E', '\u200F',
  '\u202A', '\u202B', '\u202C', '\u202D', '\u202E',
  '\u2066', '\u2067', '\u2068', '\u2069',
];

/** 线上现场昵称：`\u2067喵\u2067喵\u2067 \u2067`。 */
const RLI = '\u2067';
const BIDI_NAME = `${RLI}喵${RLI}喵${RLI} ${RLI}`;
const CLEAN_NAME = '喵喵';
const BIDI_USER_ID = 88999176;
const BIDI_USER = { id: BIDI_USER_ID, is_bot: false, first_name: BIDI_NAME, username: 'miao_miao' };

/** 任何残留 bidi 控制符的探针。 */
const RESIDUAL_BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

/** 冻结时间：上海 2026-12-13 10:00。 */
const NOW_10AM = sec('2026-12-13T02:00:00Z');

/**
 * 建立隔离的端到端夹具。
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

// ------------------------------------------------------------ 1. 全量字符覆盖

test('QA：12 个 bidi 控制符逐个经 renderNotice 渲染后全部消失，且不误伤合法不可见字符', () => {
  for (const ch of ALL_BIDI) {
    const codePoint = `U+${ch.codePointAt(0).toString(16).toUpperCase()}`;
    const text = renderNotice({
      template: DEFAULT_NOTICE_TEMPLATE,
      userId: BIDI_USER_ID,
      name: `A${ch}喵${ch}B`,
      reason: `DNS${ch}泄露`,
      courses: 1,
      minutes: 5,
      untilTs: NOW_10AM + 300,
    });
    assert.ok(!RESIDUAL_BIDI_RE.test(text), `${codePoint} 不应出现在渲染结果：${JSON.stringify(text)}`);
    assert.ok(text.includes(`A喵B`), `${codePoint} 清除后名字主体应保留：${JSON.stringify(text)}`);
    assert.ok(text.includes(`急性 <b>DNS泄露</b> 综合征`), `${codePoint} 清除后病因文案应保留：${JSON.stringify(text)}`);
  }

  // 合法字符不得被当作 bidi 控制符删掉
  const legit = ['\u200B', '\u200C', '\u200D', '\uFE0E', '\uFE0F', '\u00A0', '\u2028'];
  for (const ch of legit) {
    assert.equal(
      escapeHtml(`X${ch}Y`),
      `X${ch}Y`,
      `合法字符 U+${ch.codePointAt(0).toString(16).toUpperCase()} 不应被清理`,
    );
  }
});

// ------------------------------------------------------------ 2. 混合 HTML / 边界输入

test('QA：bidi 控制符与 HTML 敏感字符混合时，先剔控制符、再按原规则转义', () => {
  const name = `${RLI}<b>A&B "x" 'y'</b>\u200F`;
  const mention = userMention(BIDI_USER_ID, name);
  assert.ok(!RESIDUAL_BIDI_RE.test(mention), `链接文本不得残留控制符：${mention}`);
  assert.equal(
    mention,
    `<a href="tg://user?id=${BIDI_USER_ID}">&lt;b&gt;A&amp;B &quot;x&quot; &#39;y&#39;&lt;/b&gt;</a>`,
  );

  // 无 bidi 输入必须与旧实现逐字节一致（含首尾空格、空串、数字、布尔）
  assert.equal(escapeHtml('  keep  '), '  keep  ');
  assert.equal(escapeHtml(''), '');
  assert.equal(escapeHtml(0), '0');
  assert.equal(escapeHtml(false), 'false');
  assert.equal(escapeHtml('A\u200DB'), 'A\u200DB');
});

// ------------------------------------------------------------ 3. 名单与疗程算式共存

test('QA：会诊/家属名单带 bidi 昵称时清理干净，同时「疗程」算式保持正常', () => {
  const base = [
    `👤 <b>患者</b>: <a href="tg://user?id=${BIDI_USER_ID}">${CLEAN_NAME}</a>(<code>${BIDI_USER_ID}</code>)`,
    '📋 <b>确诊</b>: 急性 <b>DNS泄露</b> 综合征',
    '💊 <b>医嘱</b>: 禁言2个疗程',
    '⏱ <b>疗程</b>: 10分钟（10:10 自动出院）',
  ].join('\n');
  const text = renderSessionText({
    baseText: base,
    actions: [
      { user_id: 2001, action: 'dose', user_name: `${RLI}赵${RLI}六\u200E`, username: 'zhao' },
      { user_id: 2002, action: 'dose', user_name: `\u202EWang\u2069`, username: 'wang' },
      { user_id: 2003, action: 'discharge', user_name: `\u2067Carol\u2067`, username: 'carol' },
    ],
    untilTs: NOW_10AM + 600,
    tzName: 'Asia/Shanghai',
  });
  assert.ok(!RESIDUAL_BIDI_RE.test(text), `整张病历不得残留控制符：${JSON.stringify(text)}`);
  // 按序号递增：加大药量 2 人累计 +1+2 = +3，申请出院 1 人 -1 → 净 +2
  assert.ok(text.includes('⏱ <b>疗程</b>: 10+2分钟（10:10 自动出院）'), `疗程算式被破坏：${text}`);
  assert.ok(text.includes(`🩺 <b>专家会诊</b>: ${userMention(2001, '赵六')}、${userMention(2002, 'Wang')}`));
  assert.ok(text.includes(`🏠 <b>患者家属</b>: ${userMention(2003, 'Carol')}`));
});

// ------------------------------------------------------------ 4. 端到端与落库口径

test('QA：端到端发出的消息无控制符，但 violations.user_name 保留原始取证值', async (t) => {
  const ctx = setup(t, {
    stub: {
      botMember: { status: 'administrator', can_delete_messages: true, can_restrict_members: true },
      targetMember: { status: 'member' },
    },
  });

  await handleUpdate(makeGroupUpdate({ updateId: 9201, messageId: 701, text: 'DNS泄露', from: BIDI_USER }), ctx.env, ctx.cfg);

  const sent = ctx.stub.last('sendMessage');
  assert.ok(sent !== null, '应发出患者提醒');
  assert.ok(!RESIDUAL_BIDI_RE.test(String(sent.text)), `消息文本残留控制符：${JSON.stringify(sent.text)}`);
  assert.equal(
    sent.text.split('\n')[0],
    `👤 <b>患者</b>: <a href="tg://user?id=${BIDI_USER_ID}">${CLEAN_NAME}</a>(<code>${BIDI_USER_ID}</code>)`,
  );

  // 落库：取证字段保留原值（含 U+2067），渲染用 base_text 已清理
  const rows = ctx.db.__rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_name, BIDI_NAME, 'violations.user_name 应保留原始昵称（含控制符）以便取证');
  const sessions = [...ctx.db.__muteSessions.values()];
  assert.equal(sessions.length, 1);
  assert.ok(!RESIDUAL_BIDI_RE.test(sessions[0].base_text), `base_text 不应残留控制符：${JSON.stringify(sessions[0].base_text)}`);
});

test('QA：webhooksetup 结果页剥离 Telegram 回显里的控制符（转义行为不变）', () => {
  const page = renderRegisterPage({
    ok: true,
    code: 200,
    target: `https://example.dev/${RLI}hook`,
    info: {
      pending_update_count: 2,
      last_error_message: `${RLI}<b>bad</b>&\u200E`,
      url: `https://example.dev/${RLI}hook`,
    },
    errorText: '',
  });
  assert.ok(!RESIDUAL_BIDI_RE.test(page), `结果页残留控制符：${JSON.stringify(page)}`);
  assert.ok(page.includes('&lt;b&gt;bad&lt;/b&gt;&amp;'), 'HTML 转义行为应保持');
  assert.ok(page.includes('https://example.dev/hook'));
});

// ------------------------------------------------------------ 5. 存量数据自愈与边界语义

test('QA：存量 base_text 已烘焙 bidi 控制符时，按钮刷新/旧病历关闭重渲染会剥离干净且保留 HTML 与疗程算式', () => {
  const legacyBase = [
    `👤 <b>患者</b>: <a href="tg://user?id=${BIDI_USER_ID}">${BIDI_NAME}</a>(<code>${BIDI_USER_ID}</code>)`,
    '📋 <b>确诊</b>: 急性 <b>DNS泄露</b> 综合征',
    '💊 <b>医嘱</b>: 禁言1个疗程',
    '⏱ <b>疗程</b>: 5分钟（10:05 自动出院）',
  ].join('\n');

  // 刷新（带一次加大药量）
  const refreshed = renderSessionText({
    baseText: legacyBase,
    actions: [{ user_id: 2001, action: 'dose', user_name: 'Bob' }],
    untilTs: NOW_10AM + 60,
    tzName: 'Asia/Shanghai',
  });
  assert.ok(!RESIDUAL_BIDI_RE.test(refreshed), `存量病历重渲染仍残留控制符：${JSON.stringify(refreshed)}`);
  const lines = refreshed.split('\n');
  // 患者行：控制符剥离后名字仍排在 ID 前（存量昵称剔除控制符后遗留的单个尾随空格可接受）
  assert.match(
    lines[0],
    new RegExp(`^👤 <b>患者</b>: <a href="tg://user\\?id=${BIDI_USER_ID}">喵喵 ?</a>\\(<code>${BIDI_USER_ID}</code>\\)$`),
    `存量病历患者行异常：${lines[0]}`,
  );
  assert.ok(lines[0].indexOf('喵喵') < lines[0].indexOf(`<code>${BIDI_USER_ID}</code>`));
  assert.equal(lines[1], '📋 <b>确诊</b>: 急性 <b>DNS泄露</b> 综合征');
  assert.equal(lines[2], '💊 <b>医嘱</b>: 禁言1个疗程');
  assert.equal(lines[3], '⏱ <b>疗程</b>: 5+1分钟（10:01 自动出院）');
  assert.ok(refreshed.includes(`🩺 <b>专家会诊</b>: ${userMention(2001, 'Bob')}`));

  // 关闭旧病历（撤按钮 + 已出院后缀）
  const closed = renderSessionText({ baseText: legacyBase, actions: [], discharged: true, untilTs: 0 });
  assert.ok(!RESIDUAL_BIDI_RE.test(closed), `关闭旧病历重渲染仍残留控制符：${JSON.stringify(closed)}`);
  assert.ok(closed.endsWith('\n\n🏥 <b>患者已出院</b>'), '出院后缀应保留');
  assert.equal(closed.split('\n')[3], '⏱ <b>疗程</b>: 5分钟（10:05 自动出院）');

  // null / undefined baseText 仍按空串处理
  assert.equal(renderSessionText({ baseText: null, actions: [] }), '');
  assert.equal(renderSessionText({ baseText: undefined, actions: [] }), '');
});

test('QA：带 bidi 的输入不应连带 trim 掉本来就有的合法首尾空格', () => {
  assert.equal(escapeHtml(` Alice${RLI}`), ' Alice');
  assert.equal(escapeHtml(`  Bob${RLI}  `), '  Bob  ');
  assert.equal(escapeHtml(` Alice${RLI} `), ' Alice ');
  // 原文无首尾空白时，才清掉剔除控制符后悬空的空白（线上真实昵称场景）
  assert.equal(escapeHtml(`${RLI}喵喵${RLI}`), '喵喵');
  // 原文本身带尾随空格时按“不 trim 合法空格”口径保留该空格
  assert.equal(escapeHtml(`${RLI}喵喵 `), '喵喵 ');
  assert.equal(escapeHtml(` ${RLI}喵喵${RLI} `), ' 喵喵 ');
});
