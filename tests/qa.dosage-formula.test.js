/**
 * @file QA 独立验收：病历卡片「疗程」行动态算式（5+1分钟 / 5-3分钟）的边界、时区与并发。
 *
 * 现行算法口径：每个动作**各自独立**按参与先后递增 —— 第 k 个点「加大药量」的人 +k 分钟，
 * 第 k 个点「申请出院」的人 -k 分钟；卡片算式里的净额 = d(d+1)/2 - r(r+1)/2（d/r 为两类人数）。
 *
 * 只补工程师自测没覆盖到的四类缝隙，断言口径全部来自需求原文：
 * 1) **负向边界**：5 分钟病房被 3 个人点完「申请出院」（-1/-2/-3 = 累计 -6）——必须落在
 *    `5-6分钟` 并立即解禁，不允许出现 `5-7分钟` / NaN / 除不尽的残值；
 * 2) **时区链路**：`TZ_NAME=UTC` 时，首发病历、点击刷新、旧病历关闭三条路径都必须用
 *    `cfg.tzName` 渲染括号里的时刻（不能有哪一处偷偷退回 Asia/Shanghai）；
 * 3) **并发重试**：CAS 落空走重试分支时，卡片时间必须等于**最终落地的** until_ts，
 *    重试要沿用本次用户自己的步长（序号），算式与 DB 三方自洽；
 * 4) **兼容与不叠加**：`closeStaleSessions` 不传 tzName 的旧调用方按默认时区兜底；
 *    多次来回点击始终从 base_text 重算，不出现叠加漂移，base_text 永不被回写。
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { userMention } from '../src/format.js';
import { closeStaleSessions, renderSessionText } from '../src/interaction.js';
import { handleUpdate } from '../src/moderation.js';
import { formatClock } from '../src/time.js';

import {
  GROUP_CHAT_ID,
  TARGET_USER,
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
/** 疗程行的期望形态：`⏱ <b>疗程</b>: 5+1分钟（10:06 自动出院）`。 */
const DOSAGE_LINE_RE = /^⏱ <b>疗程<\/b>: \d+(?:[+-]\d+)?分钟（\d{2}:\d{2} 自动出院）$/;

/** 五名不同的会诊参与者（每人只能参与一次，所以必须换人点）。 */
const VISITORS = [1, 2, 3, 4, 5, 6].map((n) => ({
  id: 100000100 + n,
  is_bot: false,
  first_name: `Visitor${n}`,
}));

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
 * 建立隔离环境。
 * @param {import('node:test').TestContext} t 测试上下文。
 * @param {Object} [options] 选项。
 * @param {number} [options.now] 冻结时刻。
 * @param {Record<string, unknown>} [options.env] env 覆盖值。
 * @returns {{db: any, stub: any, env: any, cfg: any}} 夹具。
 */
function setup(t, options = {}) {
  freezeTime(t, options.now ?? NOW);
  const db = createFakeDb();
  const stub = createTelegramStub({ targetMember: RESTRICTED_MEMBER });
  t.after(() => stub.restore());
  const env = makeEnv(db, options.env ?? {});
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
 * 命中关键字的群消息。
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
 * 一次按钮点击。
 * @param {number} sessionId 病历会话 id。
 * @param {'dose'|'discharge'} action 动作。
 * @param {Record<string, any>} [overrides] makeCallbackUpdate 覆盖项。
 * @returns {Record<string, any>} callback update。
 */
function click(sessionId, action, overrides = {}) {
  clickSeq += 1;
  return makeCallbackUpdate({
    updateId: 40000 + clickSeq,
    queryId: `qa-dosage-${clickSeq}`,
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

// ------------------------------------------------ 1. 负向边界：按序号递增地减到 0

test('疗程算式边界：5 分钟病房被 3 个人点完「申请出院」→ 5-6分钟并立即解禁，不留 NaN', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // until = NOW+300 → 10:05
  const session = lastSession(ctx.db);
  assert.equal(dosageLine(session.base_text), '⏱ <b>疗程</b>: 5分钟（10:05 自动出院）', '初始基线');

  // 第 k 个申请出院的人减 k 分钟：-1 / -2 / -3（累计 -6），300 秒被减完后立即解禁。
  const script = [
    { minus: 60, cumulative: 1, line: '⏱ <b>疗程</b>: 5-1分钟（10:04 自动出院）', until: NOW + 240 },
    { minus: 120, cumulative: 3, line: '⏱ <b>疗程</b>: 5-3分钟（10:02 自动出院）', until: NOW + 120 },
    { minus: 180, cumulative: 6, line: '⏱ <b>疗程</b>: 5-6分钟（10:00 自动出院）', until: NOW },
  ];
  for (let i = 0; i < script.length; i += 1) {
    const step = script[i];
    await deliver(
      ctx,
      click(session.session_id, 'discharge', {
        messageId: session.notice_message_id,
        from: VISITORS[i],
      }),
    );

    const edited = ctx.stub.last('editMessageText');
    assert.equal(
      dosageLine(edited.text),
      step.line,
      `第 ${i + 1} 个申请出院（-${step.minus / 60} 分钟）：算式必须按累计 -${step.cumulative} 分钟、时刻同步到真实 until`,
    );
    assert.ok(!/NaN|undefined|Infinity/.test(edited.text), '不得渲染出 NaN/undefined/Infinity');
    assert.equal(lastSession(ctx.db).until_ts, step.until, 'DB until 与算式同步递减');
  }

  const last = ctx.stub.last('editMessageText');
  assert.equal(dosageLine(last.text), '⏱ <b>疗程</b>: 5-6分钟（10:00 自动出院）', '累计减完 6 分钟，300 秒被减到 0');
  assert.ok(!last.text.includes('5-7'), '已经解禁，不允许继续减成 5-7');
  assert.ok(last.text.endsWith(DISCHARGED_SUFFIX), '第 3 次要打“患者已出院”');
  assert.deepEqual(last.reply_markup, { inline_keyboard: [] }, '出院必须撤按钮');

  const stored = ctx.db.__muteSessions.get(session.session_id);
  assert.equal(stored.status, 'discharged');
  assert.equal(stored.until_ts, NOW, '立即解禁：until_ts 落到解禁时刻');
  assert.match(ctx.stub.last('answerCallbackQuery').text, /患者已出院/);

  // 第 4 个人还能点（客户端缓存），但只能走“会诊已结束”的兜底，算式不得再退一格
  const editsBefore = ctx.stub.count('editMessageText');
  const restrictsBefore = ctx.stub.count('restrictChatMember');
  await deliver(
    ctx,
    click(session.session_id, 'discharge', {
      messageId: session.notice_message_id,
      from: VISITORS[3],
    }),
  );
  assert.equal(ctx.stub.count('restrictChatMember'), restrictsBefore, '已出院不得再改禁言（不得再发 restrictChatMember）');
  assert.equal(ctx.stub.count('editMessageText'), editsBefore + 1, '兜底再撤一次按钮');
  assert.equal(dosageLine(ctx.stub.last('editMessageText').text), '⏱ <b>疗程</b>: 5-6分钟（10:00 自动出院）');
});

// ------------------------------------------------ 2. 时区链路

test('疗程算式时区：TZ_NAME=UTC 时首发病历 / 点击刷新 / 旧病历关闭都按 cfg.tzName 渲染', async (t) => {
  const ctx = setup(t, { env: { TZ_NAME: 'UTC' } });
  await deliver(ctx, hit(1)); // until = NOW+300 → UTC 02:05
  const session = lastSession(ctx.db);

  assert.equal(
    dosageLine(ctx.stub.last('sendMessage').text),
    '⏱ <b>疗程</b>: 5分钟（02:05 自动出院）',
    '首发病历必须用 cfg.tzName（UTC），不能写死东八区',
  );

  await deliver(
    ctx,
    click(session.session_id, 'dose', {
      messageId: session.notice_message_id,
      from: VISITORS[0],
    }),
  );
  assert.equal(
    dosageLine(ctx.stub.last('editMessageText').text),
    '⏱ <b>疗程</b>: 5+1分钟（02:06 自动出院）',
    '点击刷新（handleCallbackQuery → refreshNotice）也要透传 tzName',
  );

  // 同日第二次违规 → 旧病历被 closeStaleSessions 关闭，重渲染仍须用 cfg.tzName
  await deliver(ctx, hit(2));
  const edits = ctx.stub.payloads('editMessageText');
  const staleEdit = edits[edits.length - 1];
  assert.equal(staleEdit.message_id, session.notice_message_id, '编辑的是旧病历那条消息');
  assert.equal(
    dosageLine(staleEdit.text),
    '⏱ <b>疗程</b>: 5+1分钟（02:06 自动出院）',
    '旧病历关闭路径（closeStaleSessions → refreshDischargedNotice）也必须透传 tzName 与 untilTs',
  );
  assert.ok(staleEdit.text.endsWith(DISCHARGED_SUFFIX));
  assert.deepEqual(staleEdit.reply_markup, { inline_keyboard: [] });
});

// ------------------------------------------------ 3. 并发重试分支的算式与时间

test('疗程算式并发：CAS 落空走重试时，卡片时刻 = 最终落地的 until_ts，算式 = 各自动作的累计净额', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // until = NOW+300 → 10:05
  const session = lastSession(ctx.db);

  await deliver(
    ctx,
    click(session.session_id, 'dose', {
      messageId: session.notice_message_id,
      from: VISITORS[0],
    }),
  );
  assert.equal(dosageLine(ctx.stub.last('editMessageText').text), '⏱ <b>疗程</b>: 5+1分钟（10:06 自动出院）');

  // 真实交错：第三人先提交（先插参与记录、再 CAS 改 until），此刻库里 until 已是 10:07。
  const raced = raceDb(ctx.db, {
    match: isCasSql,
    before: () => {
      ctx.db.__muteSessions.get(session.session_id).until_ts = NOW + 420;
      ctx.db.__muteActions.set(`${session.session_id}|${VISITORS[2].id}`, {
        session_id: session.session_id,
        user_id: VISITORS[2].id,
        action: 'dose',
        user_name: VISITORS[2].first_name,
        username: '',
        until_ts_after: NOW + 420,
        created_at: NOW,
      });
    },
  });
  ctx.env.DB = raced;

  await deliver(
    ctx,
    click(session.session_id, 'dose', {
      messageId: session.notice_message_id,
      from: VISITORS[1],
    }),
  );

  assert.equal(raced.__fired(), 1, '前置条件：并发必须真的注入到 CAS 那一刻');
  // 本次是第 2 个加药的人 → 步长 +120 秒；重试沿用同一用户的步长（fresh 420 + 120 = 540）。
  assert.equal(lastSession(ctx.db).until_ts, NOW + 540, '重试分支按本次用户的步长叠加：10:05 +60(他人) +120(本次)');
  assert.equal(ctx.db.__muteActions.size, 3, '三条参与记录（含并发提交的那条）');

  const edited = ctx.stub.last('editMessageText');
  assert.equal(
    dosageLine(edited.text),
    `⏱ <b>疗程</b>: 5+6分钟（${formatClock(NOW + 540, 'Asia/Shanghai')} 自动出院）`,
    '三人加药累计 1+2+3=6 分钟；括号时刻必须用重试后真正落地的 until（10:09）',
  );
  assert.equal(ctx.stub.last('restrictChatMember').until_date, NOW + 540, 'Telegram 侧与库里一致');
  assert.ok(!edited.text.includes('5+1分钟'), '不能被重试前的中间值污染');
});

// ------------------------------------------------ 4. 兼容旧调用方 + 多次刷新不叠加

test('疗程算式兼容：closeStaleSessions 不传 tzName 的旧调用方按默认时区兜底，且保留已有算式', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  await deliver(
    ctx,
    click(session.session_id, 'dose', {
      messageId: session.notice_message_id,
      from: VISITORS[0],
    }),
  );
  assert.equal(dosageLine(ctx.stub.last('editMessageText').text), '⏱ <b>疗程</b>: 5+1分钟（10:06 自动出院）');

  // 旧签名（不带 tzName）直调：缺省必须是 Asia/Shanghai，不能抛异常、不能丢算式
  const closed = await closeStaleSessions({
    db: ctx.db,
    token: ctx.env.BOT_TOKEN,
    chatId: GROUP_CHAT_ID,
    userId: TARGET_USER.id,
    now: NOW,
  });

  assert.equal(closed, 1);
  const edited = ctx.stub.last('editMessageText');
  assert.equal(
    dosageLine(edited.text),
    '⏱ <b>疗程</b>: 5+1分钟（10:06 自动出院）',
    '缺省时区按 Asia/Shanghai：算式与时刻都不能丢',
  );
  assert.ok(edited.text.endsWith(DISCHARGED_SUFFIX));
  assert.deepEqual(edited.reply_markup, { inline_keyboard: [] });
  assert.equal(ctx.db.__muteSessions.get(session.session_id).status, 'closed');
});

test('疗程算式不叠加：来回复点始终从 base_text 重算，base_text 永不被回写', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);
  const baseText = session.base_text;

  // 每步的增量按参与者序号递增：+1 / +2 / -1 / +3，始终从 base_text 重算，不出现 5+1+1 之类的叠加。
  const script = [
    { action: 'dose', who: VISITORS[0], line: '⏱ <b>疗程</b>: 5+1分钟（10:06 自动出院）', until: NOW + 360 },
    { action: 'dose', who: VISITORS[1], line: '⏱ <b>疗程</b>: 5+3分钟（10:08 自动出院）', until: NOW + 480 },
    { action: 'discharge', who: VISITORS[2], line: '⏱ <b>疗程</b>: 5+2分钟（10:07 自动出院）', until: NOW + 420 },
    { action: 'dose', who: VISITORS[3], line: '⏱ <b>疗程</b>: 5+5分钟（10:10 自动出院）', until: NOW + 600 },
  ];
  for (const step of script) {
    await deliver(
      ctx,
      click(session.session_id, step.action, {
        messageId: session.notice_message_id,
        from: step.who,
      }),
    );
    const text = ctx.stub.last('editMessageText').text;
    assert.equal(dosageLine(text), step.line, `${step.action} 后疗程行应为 ${step.line}`);
    assert.equal(text.split('⏱').length - 1, 1, '疗程行只能出现一次，不能被叠加成多行');
    assert.equal(lastSession(ctx.db).until_ts, step.until);
    assert.equal(
      ctx.db.__muteSessions.get(session.session_id).base_text,
      baseText,
      'base_text 必须保持原始模板，绝不回写',
    );
  }

  // 最终正文结构：疗程行 + 两行名单，且名字仍走 userMention
  const finalText = ctx.stub.last('editMessageText').text;
  assert.ok(finalText.startsWith(ctx.db.__muteSessions.get(session.session_id).base_text.replace('5分钟（10:05 自动出院）', '5+5分钟（10:10 自动出院）')));
  assert.ok(finalText.includes(`🩺 <b>专家会诊</b>: ${userMention(VISITORS[0].id, VISITORS[0].first_name)}`));
  assert.ok(finalText.includes(`🏠 <b>患者家属</b>: ${userMention(VISITORS[2].id, VISITORS[2].first_name)}`));
});

// ------------------------------------------------ 5. 纯函数口径（不经 Telegram 也能钉死）

test('疗程算式纯函数：任意净增量与非法 untilTs 的组合都只产出合法形态，不出 NaN/undefined', () => {
  const card =
    '⏱ <b>疗程</b>: 5分钟（12:06 自动出院）';
  for (let net = -5; net <= 5; net += 1) {
    const actions = [];
    for (let i = 0; i < Math.abs(net); i += 1) {
      actions.push({
        user_id: i + 1,
        action: net > 0 ? 'dose' : 'discharge',
        user_name: `U${i}`,
        username: '',
      });
    }
    const text = renderSessionText({ baseText: card, actions, untilTs: Number.NaN, tzName: 'Asia/Shanghai' });
    const line = dosageLine(text);
    assert.match(line, DOSAGE_LINE_RE, `净增量 ${net} 的疗程行形态不合法：${line}`);
    assert.ok(!/NaN|undefined|Infinity/.test(text), `净增量 ${net} 渲染出了非法文本：${text}`);
    if (net === 0) assert.equal(line, card, '净 0 且时间未变时一个字符都不动');
  }

  // 非法 action 记录不参与计数，也不进名单
  const skewed = renderSessionText({
    baseText: card,
    actions: [
      { user_id: 1, action: 'dose', user_name: 'U1', username: '' },
      { user_id: 2, action: null, user_name: 'U2', username: '' },
      { user_id: 3, action: 'DOSE', user_name: 'U3', username: '' },
      { user_id: 4, action: '', user_name: 'U4', username: '' },
    ],
    untilTs: 0,
  });
  assert.equal(dosageLine(skewed), '⏱ <b>疗程</b>: 5+1分钟（12:06 自动出院）', '非法 action 不得被计数');
  assert.ok(!skewed.includes('U2') && !skewed.includes('U3'), '非法 action 也不得进名单');
});
