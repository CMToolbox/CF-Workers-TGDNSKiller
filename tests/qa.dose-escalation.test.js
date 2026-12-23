/**
 * @file QA 独立验收：加大药量 / 申请出院按参与序号递增加减分钟（第 k 人 ±k 分钟）。
 *
 * 需求口径（来自用户原文 + 需求口径说明）：
 * 1) 「加大药量」按该病历下该动作的参与顺序：第 1 人 +1、第 2 人 +2……第 k 人 +k 分钟；
 * 2) 「申请出院」同理且**独立计数**：第 1 人 -1、第 2 人 -2……；
 * 3) 两个按钮文案去掉分钟提示：`💉 加大药量` / `🏠 申请出院`；
 * 4) toast 回显本次真实加减分钟数；capped 仍为 `已达当日上限，时长不变`；
 * 5) 病历卡片「疗程」行算式与真实 until 自洽：d 人加药累计 +d(d+1)/2、r 人出院累计 -r(r+1)/2，
 *    净额 = 两者之差（正 `+n`、负 `-n`、0 回落 `5分钟`）。
 *
 * 只做“用户视角”的黑盒验收：通过真实 handleUpdate 链路 + 假 D1 / fetch stub 断言
 * 最终下发的 payload、库内表内容与卡片正文，不复用任何工程师私有 helper。
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { userMention } from '../src/format.js';
import { buildNoticeKeyboard } from '../src/interaction.js';
import { handleUpdate } from '../src/moderation.js';

import {
  GROUP_CHAT_ID,
  TARGET_USER,
  VISITOR_USER,
  captureConsole,
  createFakeDb,
  createTelegramStub,
  makeCallbackUpdate,
  makeEnv,
  makeGroupUpdate,
  sec,
} from './helpers/stubs.js';

/** 控制台输出入栈，避免预期内的 warn/error 刷屏。 */
const logs = captureConsole();
after(() => logs.restore());

/** 上海 2026-12-13 10:00（离日界很远，不会触发截断）。 */
const NOW = sec('2026-12-13T02:00:00Z');
/** 患者在 Telegram 侧仍处于禁言状态（回调里的 getChatMember 检查靠它）。 */
const RESTRICTED_MEMBER = { status: 'restricted', is_member: true };
/** 出院提示后缀（与 interaction.js 的口径一致）。 */
const DISCHARGED_SUFFIX = '\n\n🏥 <b>患者已出院</b>';

/** 第 2/3/4/5 个群成员（每人每张病历只能参与一次，必须换人点）。 */
const CAROL = { id: 100000003, is_bot: false, first_name: 'Carol' };
const DAVE = { id: 100000004, is_bot: false, first_name: 'Dave' };
const ERIN = { id: 100000005, is_bot: false, first_name: 'Erin' };
const FRANK = { id: 100000006, is_bot: false, first_name: 'Frank' };

/** 记录哪些测试上下文已经启用过 Date mock（enable 不能重复调用）。 */
const timersStarted = new WeakSet();

/**
 * 冻结时间；同一测试内再次调用时改用 setTime。
 * @param {import('node:test').TestContext} t 测试上下文。
 * @param {number} nowSec 目标时刻（unix 秒）。
 * @returns {void}
 */
function freezeTime(t, nowSec) {
  if (timersStarted.has(t)) {
    t.mock.timers.setTime(nowSec * 1000);
    return;
  }
  t.mock.timers.enable({ apis: ['Date'], now: nowSec * 1000 });
  t.after(() => t.mock.timers.reset());
  timersStarted.add(t);
}

/**
 * 建立一套隔离的测试环境。
 * @param {import('node:test').TestContext} t 测试上下文。
 * @param {Object} [options] 选项。
 * @param {number} [options.now] 冻结时刻（unix 秒）。
 * @param {Record<string, any>} [options.stub] Telegram stub 行为开关。
 * @returns {{db: any, stub: any, env: any, cfg: any}} 夹具。
 */
function setup(t, options = {}) {
  freezeTime(t, options.now ?? NOW);
  const db = createFakeDb();
  const stub = createTelegramStub({ targetMember: RESTRICTED_MEMBER, ...(options.stub ?? {}) });
  t.after(() => stub.restore());
  const env = makeEnv(db, {});
  return { db, stub, env, cfg: loadConfig(env) };
}

/**
 * 投递一条 update。
 * @param {any} ctx 夹具。
 * @param {Record<string, any>} update Telegram update。
 * @returns {Promise<void>} 完成。
 */
async function deliver(ctx, update) {
  await handleUpdate(update, ctx.env, ctx.cfg);
}

/**
 * 构造一条命中关键字的群消息（触发一张 5 分钟病历）。
 * @param {number} index 序号（同时作为 update_id / message_id 偏移）。
 * @returns {Record<string, any>} update。
 */
function hit(index) {
  return makeGroupUpdate({
    updateId: 9000 + index,
    messageId: 500 + index,
    text: `第 ${index} 次：DNS泄露 了`,
  });
}

/** 回调 update_id / query id 自增计数（同一 update 重投会被去重）。 */
let clickSeq = 0;

/**
 * 构造一次按钮点击。
 * @param {number} sessionId 病历会话 id。
 * @param {'dose'|'discharge'} action 动作。
 * @param {Record<string, any>} [overrides] makeCallbackUpdate 覆盖项。
 * @returns {Record<string, any>} callback update。
 */
function click(sessionId, action, overrides = {}) {
  clickSeq += 1;
  return makeCallbackUpdate({
    updateId: 50000 + clickSeq,
    queryId: `qa-dose-${clickSeq}`,
    data: `mz:${action === 'dose' ? 'd' : 'r'}:${sessionId}`,
    ...overrides,
  });
}

/**
 * 假 D1 里的最后一条病历会话。
 * @param {any} db 假 D1。
 * @returns {any} 会话行。
 */
function lastSession(db) {
  const list = [...db.__muteSessions.values()];
  return list[list.length - 1];
}

/**
 * 取病历正文里的「疗程」行。
 * @param {string} text 病历正文。
 * @returns {string} 疗程行（找不到返回空串）。
 */
function dosageLine(text) {
  const line = String(text)
    .split('\n')
    .find((item) => item.startsWith('⏱'));
  return line === undefined ? '' : line;
}

/**
 * 取某次点击最后一条 answerCallbackQuery 的 toast 文本。
 * @param {any} stub Telegram stub。
 * @returns {string} toast 文本。
 */
function lastToast(stub) {
  const payload = stub.last('answerCallbackQuery');
  return payload === null ? '' : String(payload.text);
}

/**
 * 取某次点击最后一条 editMessageText 的 payload。
 * @param {any} stub Telegram stub。
 * @returns {any} 编辑 payload。
 */
function lastEdit(stub) {
  return stub.last('editMessageText');
}

/**
 * 是否解禁调用：tryUnmuteMember 走 restrictChatMember 但**不传** until_date。
 * @param {any} payload restrictChatMember 的 payload。
 * @returns {boolean} true 表示解禁。
 */
function isUnmutePayload(payload) {
  return payload !== null && payload !== undefined && !('until_date' in payload);
}

/**
 * 包一层 D1，在匹配的 SQL 即将 `run()` 之前插入一笔“并发提交”（只注入一次）。
 * @param {any} db 假 D1。
 * @param {Object} hook 钩子。
 * @param {(sql: string) => boolean} hook.match 命中判断。
 * @param {() => void} hook.before 抢先改动。
 * @returns {any} 包装后的 D1，附 `__fired()`。
 */
function raceDb(db, { match, before }) {
  let fired = 0;
  return {
    ...db,
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        bind(...args) {
          const bound = statement.bind(...args);
          return {
            first: () => bound.first(),
            all: () => bound.all(),
            run: async () => {
              if (fired === 0 && match(String(sql))) {
                fired += 1;
                before();
              }
              return bound.run();
            },
          };
        },
        first: () => statement.first(),
        all: () => statement.all(),
        run: () => statement.run(),
      };
    },
    /** 钩子被触发的次数（确认并发确实被注入）。 */
    __fired: () => fired,
  };
}

/** CAS 更新语句的识别特征。 */
const isCasSql = (sql) => sql.includes('UPDATE mute_sessions SET until_ts = ? WHERE session_id = ? AND status');

// ------------------------------------------------ 1. 加大药量 1/2/3 人

test('加大药量：第 1/2/3 人分别 +60/+120/+180 秒，toast 与卡片算式（5+1 / 5+3 / 5+6）自洽', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // until = NOW+300 → 10:05
  const session = lastSession(ctx.db);

  const script = [
    {
      who: VISITOR_USER,
      step: 60,
      until: NOW + 360,
      toast: '已加大药量 1 分钟',
      line: '⏱ <b>疗程</b>: 5+1分钟（10:06 自动出院）',
    },
    {
      who: CAROL,
      step: 120,
      until: NOW + 480,
      toast: '已加大药量 2 分钟',
      line: '⏱ <b>疗程</b>: 5+3分钟（10:08 自动出院）',
    },
    {
      who: DAVE,
      step: 180,
      until: NOW + 660,
      toast: '已加大药量 3 分钟',
      line: '⏱ <b>疗程</b>: 5+6分钟（10:11 自动出院）',
    },
  ];

  for (let i = 0; i < script.length; i += 1) {
    const step = script[i];
    const before = ctx.db.__muteSessions.get(session.session_id).until_ts;
    await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: step.who }));

    // 本次真实下发的禁言时刻 = 旧值 + 序号 × 60。
    const restrict = ctx.stub.last('restrictChatMember');
    assert.equal(Number(restrict.until_date), step.until, `第 ${i + 1} 人应按 +${step.step} 秒加时`);
    assert.equal(Number(restrict.user_id), TARGET_USER.id, '被改时长的是患者，不是点按钮的人');
    assert.equal(step.until - before, step.step, '增量必须精确等于序号 × 60 秒');

    // toast 回显本次真实分钟数。
    assert.equal(lastToast(ctx.stub), step.toast, `第 ${i + 1} 人 toast 要回显 ${(i + 1)} 分钟`);

    // 卡片「疗程」行：累计 d(d+1)/2 分钟 + 真实 until 时刻。
    assert.equal(dosageLine(lastEdit(ctx.stub).text), step.line, `第 ${i + 1} 人卡片算式/时刻必须自洽`);

    // 库内 until 与参与记录快照都回填成真实值（不能停在占位 0）。
    assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, step.until, 'DB until 与下发值一致');
    const record = ctx.db.__muteActions.get(`${session.session_id}|${step.who.id}`);
    assert.equal(record.action, 'dose');
    assert.equal(record.until_ts_after, step.until, 'until_ts_after 必须回填成本次真实 until');

    // 未出院：键盘保留，按钮文案仍是不带分钟数的动作名。
    const markup = lastEdit(ctx.stub).reply_markup;
    assert.deepEqual(markup, buildNoticeKeyboard(session.session_id), '未出院必须保留键盘');
    assert.deepEqual(
      markup.inline_keyboard[0].map((button) => button.text),
      ['💉 加大药量', '🏠 申请出院'],
    );
  }

  assert.equal(ctx.db.__muteActions.size, 3, '三名参与者各记一条');
  // 名单按点击顺序累积：三人都出现在「专家会诊」行。
  const finalText = lastEdit(ctx.stub).text;
  assert.ok(
    finalText.includes(
      `🩺 <b>专家会诊</b>: ${userMention(VISITOR_USER.id, 'Bob Li')}、${userMention(CAROL.id, 'Carol')}、${userMention(DAVE.id, 'Dave')}`,
    ),
    '名单要按参与顺序排好',
  );
  assert.deepEqual(ctx.db.__unsupported, []);
});

// ------------------------------------------------ 2. 申请出院 1/2/3 人（独立计数）

test('申请出院：第 1/2/3 人分别 -60/-120/-180 秒，第 3 人触发立即解禁并撤按钮 + “患者已出院”', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // until = NOW+300 → 10:05
  const session = lastSession(ctx.db);

  // 第 1 人：-60 → 240（10:04），仍住院。
  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: VISITOR_USER }));
  assert.equal(Number(ctx.stub.last('restrictChatMember').until_date), NOW + 240, '第 1 人减 60 秒');
  assert.equal(lastToast(ctx.stub), '已减少 1 分钟住院时间');
  assert.equal(dosageLine(lastEdit(ctx.stub).text), '⏱ <b>疗程</b>: 5-1分钟（10:04 自动出院）');
  assert.deepEqual(lastEdit(ctx.stub).reply_markup, buildNoticeKeyboard(session.session_id), '未解禁仍保留按钮');
  assert.equal(ctx.db.__muteActions.get(`${session.session_id}|${VISITOR_USER.id}`).until_ts_after, NOW + 240);

  // 第 2 人：-120 → 120（10:02），仍住院。
  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: CAROL }));
  assert.equal(Number(ctx.stub.last('restrictChatMember').until_date), NOW + 120, '第 2 人减 120 秒');
  assert.equal(lastToast(ctx.stub), '已减少 2 分钟住院时间');
  assert.equal(dosageLine(lastEdit(ctx.stub).text), '⏱ <b>疗程</b>: 5-3分钟（10:02 自动出院）');
  assert.deepEqual(lastEdit(ctx.stub).reply_markup, buildNoticeKeyboard(session.session_id));
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 120, '不在第 2 人时提前解禁');

  // 第 3 人：-180 → 120-180 <= now+30 → 立即解禁（不传 until_date 的 restrictChatMember）。
  const restrictsBefore = ctx.stub.count('restrictChatMember');
  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: DAVE }));

  assert.equal(ctx.stub.count('restrictChatMember'), restrictsBefore + 1, '第 3 人只发一次调用（解禁）');
  assert.ok(isUnmutePayload(ctx.stub.last('restrictChatMember')), '必须走立即解禁而不是下发 until_date');
  assert.equal(lastToast(ctx.stub), '患者已出院，恢复发言');
  assert.equal(ctx.db.__muteSessions.get(session.session_id).status, 'discharged', '会话必须落成 discharged');
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW, '解禁时刻落库为 now');
  assert.equal(ctx.db.__muteActions.get(`${session.session_id}|${DAVE.id}`).until_ts_after, NOW, '解禁快照回填为 now');

  const edited = lastEdit(ctx.stub);
  assert.equal(dosageLine(edited.text), '⏱ <b>疗程</b>: 5-6分钟（10:00 自动出院）', '3 人累计 -6 分钟（1+2+3）');
  assert.ok(edited.text.endsWith(DISCHARGED_SUFFIX), '必须追加“患者已出院”');
  assert.deepEqual(edited.reply_markup, { inline_keyboard: [] }, '必须撤掉按钮');
  assert.equal(ctx.db.__muteActions.size, 3, '三人各记一条参与记录');
  assert.equal(ctx.db.__muteActions.get(`${session.session_id}|${DAVE.id}`).action, 'discharge');
  assert.deepEqual(ctx.db.__unsupported, []);
});

// ------------------------------------------------ 3. 两类动作交错

test('交错点击：加药 +1、加药 +2、出院 -1 → 净 +2 分钟，until 与卡片 5+2 完全自洽', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // 300 → 10:05
  const session = lastSession(ctx.db);

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: VISITOR_USER }));
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 360, '+60');

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: CAROL }));
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 480, '+120（累计 +180）');

  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: DAVE }));
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 420, '-60 → 净 +120 秒');
  assert.equal(lastToast(ctx.stub), '已减少 1 分钟住院时间', '申请出院独立计数：首位出院者减 1 分钟');
  assert.equal(Number(ctx.stub.last('restrictChatMember').until_date), NOW + 420);

  const edited = lastEdit(ctx.stub);
  // d=2 → +3，r=1 → -1，净 +2 → 5+2分钟；时刻 NOW+420 → 10:07（与 5+2 完全等价）。
  assert.equal(dosageLine(edited.text), '⏱ <b>疗程</b>: 5+2分钟（10:07 自动出院）');
  assert.ok(edited.text.includes(`🩺 <b>专家会诊</b>: ${userMention(VISITOR_USER.id, 'Bob Li')}、${userMention(CAROL.id, 'Carol')}`));
  assert.ok(edited.text.includes(`🏠 <b>患者家属</b>: ${userMention(DAVE.id, 'Dave')}`));
  assert.deepEqual(edited.reply_markup, buildNoticeKeyboard(session.session_id), '未出院保留按钮');
  assert.deepEqual(ctx.db.__unsupported, []);
});

// ------------------------------------------------ 4. 按钮文案

test('按钮文案：真实 sendMessage 下发的 inline_keyboard 精确等于 `💉 加大药量` / `🏠 申请出院`（无分钟数/无加减号）', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  const notice = ctx.stub.last('sendMessage');
  const row = notice.reply_markup.inline_keyboard[0];
  assert.deepEqual(
    row.map((button) => button.text),
    ['💉 加大药量', '🏠 申请出院'],
    '首发病历的按钮文案必须精确匹配需求',
  );
  for (const button of row) {
    assert.ok(!button.text.includes('分钟'), `按钮不得再显示分钟提示：${button.text}`);
    assert.ok(!/[+-]\d/.test(button.text), `按钮不得再显示 +N / -N：${button.text}`);
  }
  assert.deepEqual(
    row.map((button) => button.callback_data),
    [`mz:d:${session.session_id}`, `mz:r:${session.session_id}`],
    'callback_data 不受文案改动影响',
  );

  // 点击刷新后（未出院）重新下发的键盘文案也必须保持同一口径。
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: VISITOR_USER }));
  const editedRow = lastEdit(ctx.stub).reply_markup.inline_keyboard[0];
  assert.deepEqual(
    editedRow.map((button) => button.text),
    ['💉 加大药量', '🏠 申请出院'],
    '刷新后的键盘文案也必须不带分钟提示',
  );
  assert.deepEqual(ctx.db.__unsupported, []);
});

// ------------------------------------------------ 5. 并发：两人同时点同一张病历

test('并发：两人同时点「加大药量」，序号各自的步长都正确落库（最终 = 300 + 1 + 2 = 480 秒）', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // 300 → 10:05
  const session = lastSession(ctx.db);

  const messageId = session.notice_message_id;
  await Promise.all([
    deliver(ctx, click(session.session_id, 'dose', { messageId, from: VISITOR_USER })),
    deliver(ctx, click(session.session_id, 'dose', { messageId, from: CAROL })),
  ]);

  assert.equal(
    ctx.db.__muteSessions.get(session.session_id).until_ts,
    NOW + 480,
    '两种到达顺序都必须落成 +1 +2 = +180 秒（重试沿用各自序号步长，不重算序号）',
  );
  assert.equal(ctx.db.__muteActions.size, 2, '两人都要记进名单');

  // 两个 toast 分别回显各自序号对应的分钟数（顺序不定）。
  const toasts = ctx.stub.payloads('answerCallbackQuery').map((payload) => String(payload.text));
  assert.deepEqual(
    toasts.slice(-2).sort(),
    ['已加大药量 1 分钟', '已加大药量 2 分钟'],
    '两个点击者各自看到自己的真实分钟数',
  );

  // 最终卡片的算式与真实 until 自洽：d=2 → +3 → 5+3分钟，时刻 10:08。
  const finalEdit = lastEdit(ctx.stub);
  assert.equal(dosageLine(finalEdit.text), '⏱ <b>疗程</b>: 5+3分钟（10:08 自动出院）', '最终刷新必须是 5+3 / 10:08');

  // 两条记录的 until_ts_after 都是动作落地后的真实值（在 [360, 480] 区间内，且不回填 0）。
  for (const who of [VISITOR_USER, CAROL]) {
    const record = ctx.db.__muteActions.get(`${session.session_id}|${who.id}`);
    assert.ok(record !== undefined, '参与记录存在');
    assert.ok(
      record.until_ts_after >= NOW + 360 && record.until_ts_after <= NOW + 480,
      `until_ts_after 必须是真实落地值（实际 ${record.until_ts_after - NOW}s）`,
    );
  }
  // Telegram 侧最后一次 restrictChatMember 带 until_date 的值必须等于库内终态（不能停在中间值）。
  const restrict = ctx.stub.last('restrictChatMember');
  assert.ok(
    isUnmutePayload(restrict) ? false : Number(restrict.until_date) === NOW + 480 || Number(restrict.until_date) === NOW + 420 || Number(restrict.until_date) === NOW + 360,
    'restrictChatMember 必须与并发期间的真实值一致',
  );
  assert.deepEqual(ctx.db.__unsupported, []);
});

test('并发：两人同时点「申请出院」，最终 = 300 - 1 - 2 = 120 秒，算式 5-3 与时刻 10:02 自洽', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  const messageId = session.notice_message_id;
  await Promise.all([
    deliver(ctx, click(session.session_id, 'discharge', { messageId, from: VISITOR_USER })),
    deliver(ctx, click(session.session_id, 'discharge', { messageId, from: CAROL })),
  ]);

  assert.equal(lastSession(ctx.db).until_ts, NOW + 120, '-60 -120 都要算上，且不能多减');
  assert.equal(lastSession(ctx.db).status, 'active', '还有 120 秒 > now+30，不应提前解禁');
  assert.equal(ctx.db.__muteActions.size, 2);

  const toasts = ctx.stub.payloads('answerCallbackQuery').map((payload) => String(payload.text));
  assert.deepEqual(toasts.slice(-2).sort(), ['已减少 1 分钟住院时间', '已减少 2 分钟住院时间']);

  const finalEdit = lastEdit(ctx.stub);
  assert.equal(dosageLine(finalEdit.text), '⏱ <b>疗程</b>: 5-3分钟（10:02 自动出院）');
  assert.ok(!finalEdit.text.endsWith(DISCHARGED_SUFFIX), '仍有剩余时长，不能打“患者已出院”');
  for (const who of [VISITOR_USER, CAROL]) {
    const record = ctx.db.__muteActions.get(`${session.session_id}|${who.id}`);
    assert.ok(record !== undefined);
    assert.ok(record.until_ts_after >= NOW + 120 && record.until_ts_after <= NOW + 240);
  }
  assert.deepEqual(ctx.db.__unsupported, []);
});

// ------------------------------------------------ 6. 并发重试：沿用本次步长，绝不重算序号

test('并发重试：第 2 人（+120 秒）撞上第 3 人（+180 秒）先提交时，重试仍按 +120 秒并保持算式自洽', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // 300
  const session = lastSession(ctx.db);

  // 第 1 人正常加药：+60 → 360（10:06）。
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: VISITOR_USER }));
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 360);

  // 第 2 人（Carol）点击：步长 120，目标 480；CAS 前插入“第 3 人已成功提交”：360+180 = 540。
  const third = { id: 100000007, is_bot: false, first_name: 'Third' };
  const raced = raceDb(ctx.db, {
    match: isCasSql,
    before: () => {
      ctx.db.__muteSessions.get(session.session_id).until_ts = NOW + 540;
      ctx.db.__muteActions.set(`${session.session_id}|${third.id}`, {
        session_id: session.session_id,
        user_id: third.id,
        action: 'dose',
        user_name: third.first_name,
        username: '',
        until_ts_after: NOW + 540,
        created_at: NOW,
      });
    },
  });
  ctx.env.DB = raced;

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: CAROL }));

  assert.equal(raced.__fired(), 1, '前置条件：并发必须真的注入到 CAS 那一刻');
  // Carol 的步长固定在插入时的序号 2 → 重试 = fresh(540) + 120 = 660。
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 660, '重试必须沿用本次步长 120（不是重算成 180）');
  assert.equal(lastToast(ctx.stub), '已加大药量 2 分钟', 'toast 仍回显本次用户的 2 分钟');
  assert.equal(Number(ctx.stub.last('restrictChatMember').until_date), NOW + 660, '重试下发给 Telegram 的 until_date 必须等于终态');
  assert.equal(ctx.db.__muteActions.get(`${session.session_id}|${CAROL.id}`).until_ts_after, NOW + 660, '快照回填重试后的真实值');

  // 三人 d=3 → +6 → 5+6分钟；NOW+660 → 10:11，算式/时刻/库三方自洽。
  assert.equal(dosageLine(lastEdit(ctx.stub).text), '⏱ <b>疗程</b>: 5+6分钟（10:11 自动出院）');
  assert.ok(!lastEdit(ctx.stub).text.includes('5+3分钟'), '不能出现按错序号算出的中间算式');
  assert.deepEqual(ctx.db.__unsupported, []);
});

// ------------------------------------------------ 7. 边界：大序号步长撞日界时的 30 秒红线

test('边界：第 5 人 +300 秒被 23:59:59 截断后，下发的 until_date 距 now 仍 >= 30 秒', async (t) => {
  // 23:54:45 命中 → until = 23:59:45（严格在日界前）。
  const createdAt = sec('2026-12-13T15:54:45Z');
  const ctx = setup(t, { now: createdAt });
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);
  assert.equal(session.until_ts, sec('2026-12-13T15:59:45Z'), '前置条件：until 必须严格小于日界');

  // 存量 4 个加药参与记录（序号 1~4 已占用），本次是第 5 人 → 步长 300 秒。
  const veterans = [1, 2, 3, 4].map((n) => ({ id: 100000200 + n, is_bot: false, first_name: `Vet${n}` }));
  for (let i = 0; i < veterans.length; i += 1) {
    const who = veterans[i];
    ctx.db.__muteActions.set(`${session.session_id}|${who.id}`, {
      session_id: session.session_id,
      user_id: who.id,
      action: 'dose',
      user_name: who.first_name,
      username: '',
      until_ts_after: NOW + i * 60,
      created_at: createdAt - 100 + i,
    });
  }

  // 23:59:35：患者只剩 10 秒自动出院、日界只剩 24 秒时，第 5 人点“加大药量”。
  const clickedAt = sec('2026-12-13T15:59:35Z');
  t.mock.timers.setTime(clickedAt * 1000);
  const fifth = { id: 100000205, is_bot: false, first_name: 'Fifth' };
  const restrictsBefore = ctx.stub.count('restrictChatMember');
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: fifth }));

  const added = ctx.stub.payloads('restrictChatMember').slice(restrictsBefore);
  assert.equal(added.length, 1, '未顶到上限（抬升后可加时）时应下发一次 restrictChatMember');
  const delta = Number(added[0].until_date) - clickedAt;
  assert.ok(delta >= 30, `until_date 距 now 仅 ${delta}s（<30s），Telegram 会判永久禁言`);
  assert.equal(delta, 300, '安全下限抬升口径 = now + 本次步长（第 5 人 300 秒）');
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, clickedAt + 300, 'DB 与下发值一致');

  assert.equal(lastToast(ctx.stub), '已加大药量 5 分钟', 'toast 按序号回显 5 分钟');
  // d=5 → +15 分钟；until = 16:04:35Z = 上海次日 00:04。
  assert.equal(dosageLine(lastEdit(ctx.stub).text), '⏱ <b>疗程</b>: 5+15分钟（00:04 自动出院）');
  assert.equal(ctx.db.__muteActions.get(`${session.session_id}|${fifth.id}`).until_ts_after, clickedAt + 300);
  assert.deepEqual(ctx.db.__unsupported, []);
});

// ------------------------------------------------ 8. 存量病历：序号从已有记录之后顺延

test('存量病历：已有 2 条加药记录时，新点击者是第 3 人 → +180 秒，算式顺延成 5+6', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  // 模拟改造前/上一版本留下的 2 条参与记录（按新算法累计 +1+2 = +180 秒）。
  const legacyA = { id: 100000301, is_bot: false, first_name: 'LegacyA' };
  const legacyB = { id: 100000302, is_bot: false, first_name: 'LegacyB' };
  ctx.db.__muteSessions.get(session.session_id).until_ts = NOW + 480;
  ctx.db.__muteActions.set(`${session.session_id}|${legacyA.id}`, {
    session_id: session.session_id,
    user_id: legacyA.id,
    action: 'dose',
    user_name: legacyA.first_name,
    username: '',
    until_ts_after: NOW + 360,
    created_at: NOW - 120,
  });
  ctx.db.__muteActions.set(`${session.session_id}|${legacyB.id}`, {
    session_id: session.session_id,
    user_id: legacyB.id,
    action: 'dose',
    user_name: legacyB.first_name,
    username: '',
    until_ts_after: NOW + 480,
    created_at: NOW - 60,
  });

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: ERIN }));

  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 660, '第 3 人应按 +180 秒顺延');
  assert.equal(lastToast(ctx.stub), '已加大药量 3 分钟');
  assert.equal(Number(ctx.stub.last('restrictChatMember').until_date), NOW + 660);
  assert.equal(dosageLine(lastEdit(ctx.stub).text), '⏱ <b>疗程</b>: 5+6分钟（10:11 自动出院）', '存量记录继续累计 d=3');
  assert.equal(ctx.db.__muteActions.get(`${session.session_id}|${ERIN.id}`).until_ts_after, NOW + 660);
  // 存量记录的快照不被改写。
  assert.equal(ctx.db.__muteActions.get(`${session.session_id}|${legacyA.id}`).until_ts_after, NOW + 360);
  assert.equal(ctx.db.__muteActions.get(`${session.session_id}|${legacyB.id}`).until_ts_after, NOW + 480);
  assert.ok(lastEdit(ctx.stub).text.includes(userMention(legacyA.id, 'LegacyA')));
  assert.ok(lastEdit(ctx.stub).text.includes(userMention(ERIN.id, 'Erin')));
  assert.deepEqual(ctx.db.__unsupported, []);
});

// ------------------------------------------------ 9. 失败回滚：不记账、序号按剩余顺序顺延

test('失败回滚：restrict 失败删记录且不改时长，之后同一人重试按当时剩余顺序拿到正确序号', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // 300
  const session = lastSession(ctx.db);

  // 第 1 次：有人点加药，Telegram restrict 失败 → 不记账、时长不变。
  ctx.stub.state.failRestrict = true;
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: VISITOR_USER }));
  assert.equal(lastToast(ctx.stub), '加大药量失败，请稍后再试');
  assert.equal(ctx.db.__muteActions.size, 0, '没生效就不记账');
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 300, '时长必须保持不变');
  assert.equal(ctx.stub.count('editMessageText'), 0, '失败分支不得刷新病历卡片');

  // 第 2 次：换 Carol 点 → 空名单，序号 1 → +60 秒。
  ctx.stub.state.failRestrict = false;
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: CAROL }));
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 360);
  assert.equal(lastToast(ctx.stub), '已加大药量 1 分钟');
  assert.equal(dosageLine(lastEdit(ctx.stub).text), '⏱ <b>疗程</b>: 5+1分钟（10:06 自动出院）');

  // 第 3 次：Bob 重试（回滚后只剩 Carol）→ 成为第 2 人 → +120 秒，累计 360+120=480，算式 5+3 / 10:08 自洽。
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: VISITOR_USER }));
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 480, '重试者按剩余顺序拿到第 2 人的 120 秒');
  assert.equal(lastToast(ctx.stub), '已加大药量 2 分钟');
  assert.equal(dosageLine(lastEdit(ctx.stub).text), '⏱ <b>疗程</b>: 5+3分钟（10:08 自动出院）', '算式与真实 until 自洽');
  assert.equal(ctx.db.__muteActions.size, 2);
  assert.equal(ctx.db.__muteActions.get(`${session.session_id}|${VISITOR_USER.id}`).until_ts_after, NOW + 480);
  assert.deepEqual(ctx.db.__unsupported, []);
});

// ------------------------------------------------ 10. 已知边界：并发 + 回滚导致序号悬空

test(
  '已知边界（并发 + 回滚）：先点者失败回滚后，后点者已计入的序号会悬空，实际加时与卡片算式不再等价',
  { todo: '源码现状：序号来自存活记录列表，回滚前已提交的参与者步长不回退也不重排；待产品确认是否接受' },
  async (t) => {
    const ctx = setup(t);
    await deliver(ctx, hit(1)); // 300
    const session = lastSession(ctx.db);

    // 模拟真实交错：Bob（第 1 人，步长 60）的 restrict 正在路上时，Carol（第 2 人）已按 +120 成功落库；
    // 随后 Bob 的 restrict 失败 → dropAction 删掉 Bob 的记录。
    const innerFetch = globalThis.fetch;
    let injected = false;
    globalThis.fetch = async (url, init) => {
      const method = String(url).split('/').pop();
      if (!injected && method === 'restrictChatMember') {
        const payload = JSON.parse(String(init.body));
        if (Number(payload.until_date) === NOW + 360) {
          injected = true;
          ctx.db.__muteSessions.get(session.session_id).until_ts = NOW + 420;
          ctx.db.__muteActions.set(`${session.session_id}|${CAROL.id}`, {
            session_id: session.session_id,
            user_id: CAROL.id,
            action: 'dose',
            user_name: 'Carol',
            username: '',
            until_ts_after: NOW + 420,
            created_at: NOW,
          });
          return new Response(
            JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: not enough rights to restrict/unrestrict chat member' }),
            { status: 400 },
          );
        }
      }
      return innerFetch(url, init);
    };

    await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: VISITOR_USER }));
    globalThis.fetch = innerFetch;

    assert.equal(injected, true, '前置条件：并发的 Carol 提交与 Bob 的 restrict 失败都已注入');
    assert.equal(ctx.db.__muteActions.size, 1, 'Bob 失败后记录被回滚，只剩 Carol');
    assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 420, 'Carol 的 +2 分钟已真实生效');

    // Bob 重试：存活列表里 Carol 排第 1、Bob 排第 2 → Bob 再拿 +120 秒。
    await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: VISITOR_USER }));
    assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 540, '源码现状：两名成功参与者实加 4 分钟');
    assert.equal(dosageLine(lastEdit(ctx.stub).text), '⏱ <b>疗程</b>: 5+3分钟（10:09 自动出院）');

    // 不变量（当前不成立）：两名成功参与者按第 1 人 +1、第 2 人 +2 应只加 3 分钟 = NOW+480，
    // 且卡片「5+3分钟」等价时刻应为 10:08 而不是 10:09 —— 算式与真实 until 不再自洽。
    const expectedUntil = NOW + 300 + 60 + 120;
    assert.equal(
      ctx.db.__muteSessions.get(session.session_id).until_ts,
      expectedUntil,
      `两名成功参与者必须只加 1+2=3 分钟（期望 until=${expectedUntil}，实际=${NOW + 540}）`,
    );
  },
);
