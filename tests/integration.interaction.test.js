/**
 * @file 集成测试：互动病历（按钮会诊）—— 真实 handleUpdate / worker.fetch 跑完整链路。
 *
 * 外部世界全部替换：D1 -> 内存假实现（含 0002 两张表），api.telegram.org -> fetch stub，
 * Date -> node:test 冻结。断言只看**最终发出的 fetch payload** 与假 D1 的表内容，
 * 因此不绑死内部函数命名。
 *
 * 覆盖口径：
 * 1) 按钮只随“已禁言患者”的病历下发；2) 加大药量 +60 且被当日 23:59:59 截断；
 * 3) 申请出院 -60，减到安全阈值内立即解禁并撤按钮；4) 每人只能参与一次（重复/互斥都只弹 toast）；
 * 5) 患者到期/已出院后再点按钮的兜底；6) 新病历关闭旧病历；
 * 7) 回调异常、编辑失败、message is not modified 都不破坏 webhook 200。
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { userMention } from '../src/format.js';
import { buildNoticeKeyboard } from '../src/interaction.js';
import worker from '../src/index.js';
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

/** 控制台输出入栈，避免预期内的 warn/error 刷屏（断言失败时可人工翻看）。 */
const logs = captureConsole();
after(() => logs.restore());

/** 上海 2026-12-13 10:00（离日界很远，不会触发截断）。 */
const NOW = sec('2026-12-13T02:00:00Z');
/** 上海 2026-12-13 当天 23:59:59。 */
const DAY_END = sec('2026-12-13T15:59:59Z');
/** 出院提示后缀（与 interaction.js 的口径一致）。 */
const DISCHARGED_SUFFIX = '\n\n🏥 <b>患者已出院</b>';
/** 第三个群成员（名单里要能区分开）。 */
const CAROL = { id: 100000003, is_bot: false, first_name: 'Carol' };
/** 第四个群成员。 */
const DAVE = { id: 100000004, is_bot: false, first_name: 'Dave' };
/** 患者在本群的状态：仍在禁言（按钮回调里的 getChatMember 检查要靠它）。 */
const RESTRICTED_MEMBER = { status: 'restricted', is_member: true };

/** 记录哪些测试上下文已经启用过 Date mock（enable 不能重复调用）。 */
const timersStarted = new WeakSet();

/**
 * 冻结时间；同一测试内多次调用时改用 setTime。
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
 * @param {import('node:test').TestContext} t 测试上下文（用来自动清理 Date mock）。
 * @param {Object} [options] 选项。
 * @param {number} [options.now] 冻结时刻（unix 秒）。
 * @param {Record<string, any>} [options.stub] Telegram stub 行为开关。
 * @param {Record<string, unknown>} [options.env] env 覆盖值。
 * @returns {{db: any, stub: any, env: any, cfg: any}} 夹具。
 */
function setup(t, options = {}) {
  freezeTime(t, options.now ?? NOW);
  const db = createFakeDb();
  const stub = createTelegramStub({ targetMember: RESTRICTED_MEMBER, ...(options.stub ?? {}) });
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
 * 构造一条命中关键字的群消息。
 * @param {number} index 序号（同时用作 update_id / message_id 偏移）。
 * @param {Record<string, any>} [overrides] 覆盖项。
 * @returns {Record<string, any>} update。
 */
function hit(index, overrides = {}) {
  return makeGroupUpdate({
    updateId: 9000 + index,
    messageId: 500 + index,
    text: `第 ${index} 次：DNS泄露 了`,
    ...overrides,
  });
}

/** 回调 update_id / query id 自增计数器（同一 update 重投会被去重，所以每次点击都要新 id）。 */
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
    updateId: 20000 + clickSeq,
    queryId: `cbq-${clickSeq}`,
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
 * 构造一个 POST webhook 请求（走真实 worker.fetch，验证恒 200）。
 * @param {Record<string, any>} update Telegram update。
 * @returns {Request} 请求对象。
 */
function webhookRequest(update) {
  return new Request('https://bot.example.com/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(update),
  });
}

// ------------------------------------------------ 1. 按钮下发

test('按钮：仅“已禁言患者”的病历挂两个按钮，管理员通知保持无按钮', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));

  const notice = ctx.stub.last('sendMessage');
  const session = lastSession(ctx.db);
  assert.equal(session.status, 'active');
  assert.equal(session.chat_id, GROUP_CHAT_ID);
  assert.equal(session.user_id, TARGET_USER.id);
  assert.equal(session.until_ts, NOW + 300, '首次命中 5 分钟');
  assert.equal(session.notice_message_id, 42, '应回填 sendMessage 返回的 message_id');
  assert.equal(session.base_text, notice.text, '病历原文整段留档，供每次重渲染');

  const rows = notice.reply_markup.inline_keyboard;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].length, 2);
  assert.deepEqual(
    rows[0].map((button) => button.callback_data),
    [`mz:d:${session.session_id}`, `mz:r:${session.session_id}`],
  );
  assert.match(rows[0][0].text, /加大药量/);
  assert.match(rows[0][1].text, /申请出院/);
  assert.deepEqual(
    rows[0].map((button) => button.text),
    ['💉 加大药量', '🏠 申请出院'],
    '按钮文案只写动作名（不再显示加减分钟数）',
  );
  assert.deepEqual(ctx.db.__unsupported, []);

  // 管理员/群主：通知照发，但不挂按钮、不建会话。
  const adminCtx = setup(t, { stub: { targetMember: { status: 'administrator' } } });
  await deliver(adminCtx, hit(1));
  assert.equal(adminCtx.stub.last('sendMessage').reply_markup, undefined, '管理员通知不得挂按钮');
  assert.equal(adminCtx.db.__muteSessions.size, 0, '管理员不建病历会话');
});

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

/**
 * 病历卡里「疗程」行改写成期望的算式（其余行原样保留）。
 *
 * 病历卡片每次刷新都会按净点击次数重算这一行，所以断言不能直接拿 base_text 比，
 * 而要用这个 helper 构造期望正文，顺带把「换行/其余行没被破坏」也钉住。
 * @param {string} baseText 病历原文（默认模板）。
 * @param {string} minutes 期望的分钟算式，如 `5+1` / `5-1` / `5`。
 * @param {string} until 期望的“自动出院”时刻 HH:MM。
 * @returns {string} 期望的病历正文。
 */
function dosageCard(baseText, minutes, until) {
  return baseText.replace(
    /⏱ <b>疗程<\/b>: \d+分钟（[^（）]* 自动出院）/,
    `⏱ <b>疗程</b>: ${minutes}分钟（${until} 自动出院）`,
  );
}

// ------------------------------------------------ 2. 加大药量

test('加大药量：until_ts +60，病历追加会诊名单并保留键盘', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  const callback = click(session.session_id, 'dose', { messageId: session.notice_message_id });
  await deliver(ctx, callback);

  const restricts = ctx.stub.payloads('restrictChatMember');
  assert.equal(restricts.length, 2, '首次命中禁言一次 + 加大药量再一次');
  assert.equal(restricts[1].user_id, TARGET_USER.id, '被改时长的是患者，不是点按钮的人');
  assert.equal(restricts[1].until_date, NOW + 360);
  assert.equal(restricts[1].use_independent_chat_permissions, true);

  const edited = ctx.stub.last('editMessageText');
  assert.equal(edited.chat_id, GROUP_CHAT_ID);
  assert.equal(edited.message_id, session.notice_message_id);
  assert.equal(edited.parse_mode, 'HTML');
  assert.deepEqual(edited.link_preview_options, { is_disabled: true });
  assert.equal(
    edited.text,
    // until = NOW+360 → 上海 10:06；「疗程」行从 5分钟 变成 5+1分钟。
    `${dosageCard(session.base_text, '5+1', '10:06')}\n🩺 <b>专家会诊</b>: ${userMention(VISITOR_USER.id, 'Bob Li')}`,
    '追加一行专家会诊名单，人名走 userMention；疗程行显示 5+1分钟',
  );
  assert.deepEqual(edited.reply_markup, buildNoticeKeyboard(session.session_id), '未出院，键盘保留');

  const stored = ctx.db.__muteSessions.get(session.session_id);
  assert.equal(stored.until_ts, NOW + 360);
  const action = [...ctx.db.__muteActions.values()][0];
  assert.equal(action.action, 'dose');
  assert.equal(action.user_id, VISITOR_USER.id);
  assert.equal(action.user_name, 'Bob Li');
  assert.equal(action.until_ts_after, NOW + 360);

  const answered = ctx.stub.last('answerCallbackQuery');
  assert.equal(answered.callback_query_id, callback.callback_query.id);
  assert.match(answered.text, /已加大药量/);
  assert.deepEqual(ctx.db.__unsupported, []);
});

test('加大药量：已顶到当日 23:59:59 时名单照记但时长不变，也不再下发禁言', async (t) => {
  const lateNight = sec('2026-12-13T15:59:00Z'); // 上海 23:59:00，距日界 59 秒
  const ctx = setup(t, { now: lateNight });
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  // 首次禁言：min(now+300, 23:59:59) 不足 60 秒安全线，被抬到 now+60（= 次日 00:00:00）。
  assert.equal(session.until_ts, lateNight + 60);
  assert.ok(session.until_ts > DAY_END, '安全下限允许略微越过午夜');

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id }));

  assert.equal(ctx.stub.count('restrictChatMember'), 1, '已到当日上限，不再调用 restrictChatMember');
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, lateNight + 60, '时长不变');
  assert.equal(ctx.db.__muteActions.size, 1, '仍记录该用户的“专家会诊”名单');

  const edited = ctx.stub.last('editMessageText');
  assert.equal(
    edited.text,
    // 时长没变（until = 次日 00:00），但点击确实发生过 → 疗程行按净点击写 5+1分钟。
    `${dosageCard(session.base_text, '5+1', '00:00')}\n🩺 <b>专家会诊</b>: ${userMention(VISITOR_USER.id, 'Bob Li')}`,
  );
  assert.match(ctx.stub.last('answerCallbackQuery').text, /上限/, '要告诉点击者时长没变');
});

// ------------------------------------------------ 3. 申请出院

test('申请出院：减 60 秒后仍有余量时改为新 until，保留按钮且不写出院提示', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db); // until = NOW+300

  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id }));

  const restricts = ctx.stub.payloads('restrictChatMember');
  assert.equal(restricts.length, 2);
  assert.equal(restricts[1].until_date, NOW + 240, '严格 oldUntil-60，绝不能套用 now+60 抬升');
  assert.equal(restricts[1].user_id, TARGET_USER.id);

  const edited = ctx.stub.last('editMessageText');
  assert.equal(
    edited.text,
    // until = NOW+240 → 上海 10:04；疗程行变成 5-1分钟。
    `${dosageCard(session.base_text, '5-1', '10:04')}\n🏠 <b>患者家属</b>: ${userMention(VISITOR_USER.id, 'Bob Li')}`,
  );
  assert.ok(!edited.text.includes('患者已出院'), '还有余量，不能写出院提示');
  assert.deepEqual(edited.reply_markup, buildNoticeKeyboard(session.session_id), '按钮保留，后面的人还能点');

  const stored = ctx.db.__muteSessions.get(session.session_id);
  assert.equal(stored.until_ts, NOW + 240);
  assert.equal(stored.status, 'active', '人还在住院，会话继续 active');
  assert.match(ctx.stub.last('answerCallbackQuery').text, /减少/);
});

test('申请出院：减到 30 秒安全线以内立即解禁，撤按钮并打“患者已出院”', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // until = NOW+300
  const session = lastSession(ctx.db);

  // 走到 10:04:30（剩余 30 秒）：再减 60 秒已过期 -> 必须立即解禁。
  t.mock.timers.setTime((NOW + 270) * 1000);
  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id }));

  const restricts = ctx.stub.payloads('restrictChatMember');
  assert.equal(restricts.length, 2);
  const unmute = restricts[1];
  assert.equal(unmute.until_date, undefined, '解禁不能带 until_date（<30 秒会被 Telegram 当永久禁言）');
  assert.equal(unmute.use_independent_chat_permissions, true);
  const permissions = unmute.permissions;
  assert.equal(Object.keys(permissions).length, 14, '必须覆盖 14 项权限，否则未列出的会被当 false');
  for (const key of Object.keys(permissions)) assert.equal(permissions[key], true, `${key} 必须显式放行`);

  const edited = ctx.stub.last('editMessageText');
  assert.equal(
    edited.text,
    // 立即解禁：时间落到解禁时刻（NOW+270 → 10:04），疗程行仍保留 5-1分钟 的算式。
    `${dosageCard(session.base_text, '5-1', '10:04')}\n🏠 <b>患者家属</b>: ${userMention(VISITOR_USER.id, 'Bob Li')}${DISCHARGED_SUFFIX}`,
  );
  assert.deepEqual(edited.reply_markup, { inline_keyboard: [] }, '出院必须撤掉键盘');

  const stored = ctx.db.__muteSessions.get(session.session_id);
  assert.equal(stored.status, 'discharged');
  assert.equal(stored.until_ts, NOW + 270, 'until_ts 落到解禁时刻');
  assert.ok(stored.closed_at > 0, '要记 closed_at');
  assert.match(ctx.stub.last('answerCallbackQuery').text, /患者已出院/);
  assert.deepEqual(ctx.db.__unsupported, []);
});

// ------------------------------------------------ 4. 参与资格（每人一次）

test('每人只能参与一次：互斥点击与重复点击都只弹 toast，不改病历', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id }));
  const restrictsAfterDose = ctx.stub.count('restrictChatMember');
  const editsAfterDose = ctx.stub.count('editMessageText');

  // 同一人想再点「申请出院」
  const second = click(session.session_id, 'discharge', { messageId: session.notice_message_id });
  await deliver(ctx, second);
  assert.equal(ctx.stub.count('restrictChatMember'), restrictsAfterDose, '被拒的点击不得改动禁言');
  assert.equal(ctx.stub.count('editMessageText'), editsAfterDose, '被拒的点击不刷新病历');
  assert.equal(ctx.db.__muteActions.size, 1, '不得写入第二条参与记录');
  const rejected = ctx.stub.last('answerCallbackQuery');
  assert.equal(rejected.callback_query_id, second.callback_query.id);
  assert.match(rejected.text, /您已加大药量，不能再申请出院/);

  // 同一按钮重复点
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id }));
  assert.match(ctx.stub.last('answerCallbackQuery').text, /您已参与过本次会诊/);
  assert.equal(ctx.stub.count('restrictChatMember'), restrictsAfterDose);
  assert.equal(ctx.db.__muteActions.size, 1);

  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 360, '时长只加过一次');
});

test('名单：不同用户可分别点两种按钮，按点击顺序累积、互不排斥', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: VISITOR_USER }));
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: CAROL }));
  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: DAVE }));

  const edited = ctx.stub.last('editMessageText');
  assert.equal(
    edited.text,
    // 按序号递增：加药第 1 人 +1、第 2 人 +2（累计 +3）；出院第 1 人 -1 → 净 +2 → 5+2分钟，until = NOW+420 → 10:07。
    `${dosageCard(session.base_text, '5+2', '10:07')}` +
      `\n🩺 <b>专家会诊</b>: ${userMention(VISITOR_USER.id, 'Bob Li')}、${userMention(CAROL.id, 'Carol')}` +
      `\n🏠 <b>患者家属</b>: ${userMention(DAVE.id, 'Dave')}`,
    '两行互不排斥，各自按点击顺序；疗程行只显示净增量',
  );
  assert.equal(ctx.stub.last('restrictChatMember').until_date, NOW + 420, '+60 +120 -60 = +120');
  assert.deepEqual(edited.reply_markup, buildNoticeKeyboard(session.session_id));
  assert.equal(ctx.db.__muteActions.size, 3);
});

// ------------------------------------------------ 5. 到期 / 已出院的兜底

test('患者到期后再点按钮：撤按钮 + 提示已出院，不再调用禁言', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // until = NOW+300
  const session = lastSession(ctx.db);

  t.mock.timers.setTime((NOW + 300) * 1000); // 正好到点
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id }));

  assert.equal(ctx.stub.count('restrictChatMember'), 1, '患者已到期，不得再下发禁言');
  const edited = ctx.stub.last('editMessageText');
  assert.equal(edited.text, `${session.base_text}${DISCHARGED_SUFFIX}`);
  assert.deepEqual(edited.reply_markup, { inline_keyboard: [] });
  assert.equal(ctx.db.__muteSessions.get(session.session_id).status, 'discharged');
  assert.equal(ctx.db.__muteActions.size, 0, '到期的病历不再记账');
  assert.match(ctx.stub.last('answerCallbackQuery').text, /患者已出院/);
});

test('患者已被管理员提前解禁：点击按已出院收尾，不重新禁言', async (t) => {
  // targetMember=member 表示 Telegram 侧已不在禁言状态（管理员手工解禁 / 已到期）。
  const ctx = setup(t, { stub: { targetMember: { status: 'member' } } });
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);
  const restrictsAfterHit = ctx.stub.count('restrictChatMember');

  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id }));

  assert.equal(ctx.stub.count('restrictChatMember'), restrictsAfterHit, '不得把已解禁的人重新禁言');
  const edited = ctx.stub.last('editMessageText');
  assert.equal(edited.text, `${session.base_text}${DISCHARGED_SUFFIX}`);
  assert.deepEqual(edited.reply_markup, { inline_keyboard: [] });
  assert.equal(ctx.db.__muteSessions.get(session.session_id).status, 'discharged');
  assert.match(ctx.stub.last('answerCallbackQuery').text, /患者已出院/);
});

test('已出院的病历再被点：兜底撤按钮并提示本次会诊已结束', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  // 先正常出院
  t.mock.timers.setTime((NOW + 270) * 1000);
  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id }));
  assert.equal(ctx.db.__muteSessions.get(session.session_id).status, 'discharged');
  const restrictsAfterDischarge = ctx.stub.count('restrictChatMember');
  const editsAfterDischarge = ctx.stub.count('editMessageText');

  // 客户端缓存导致按钮还能点
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id }));

  assert.equal(ctx.stub.count('restrictChatMember'), restrictsAfterDischarge, '已出院不得再改时长');
  assert.equal(ctx.stub.count('editMessageText'), editsAfterDischarge + 1, '兜底再撤一次按钮');
  assert.deepEqual(ctx.stub.last('editMessageText').reply_markup, { inline_keyboard: [] });
  assert.ok(ctx.stub.last('editMessageText').text.endsWith(DISCHARGED_SUFFIX));
  assert.match(ctx.stub.last('answerCallbackQuery').text, /本次会诊已结束/);
});

// ------------------------------------------------ 6. 旧病历关闭

test('同一天再次违规生成新病历时，旧病历被关闭（撤按钮 + 提示已出院）', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const first = lastSession(ctx.db);
  await deliver(ctx, hit(2)); // 同日第二次 -> 10 分钟
  const second = lastSession(ctx.db);

  assert.notEqual(second.session_id, first.session_id);
  assert.equal(ctx.db.__muteSessions.get(first.session_id).status, 'closed', '旧病历必须被关闭');
  assert.equal(ctx.db.__muteSessions.get(second.session_id).status, 'active');
  assert.equal(ctx.db.__muteSessions.get(first.session_id).closed_at, NOW);

  const edits = ctx.stub.payloads('editMessageText');
  assert.equal(edits.length, 1, '只编辑旧病历那一条消息');
  assert.equal(edits[0].chat_id, GROUP_CHAT_ID);
  assert.equal(edits[0].message_id, first.notice_message_id, '编辑的是旧病历消息，不是新的');
  assert.equal(edits[0].text, `${first.base_text}${DISCHARGED_SUFFIX}`);
  assert.deepEqual(edits[0].reply_markup, { inline_keyboard: [] });

  // 旧病历的按钮就算还能点，也只走“会诊已结束”的兜底
  await deliver(ctx, click(first.session_id, 'dose', { messageId: first.notice_message_id }));
  assert.equal(ctx.stub.count('restrictChatMember'), 2, '旧病历不得再改禁言（只有两次命中各禁言一次）');
  assert.match(ctx.stub.last('answerCallbackQuery').text, /本次会诊已结束/);
});

test('旧病历消息编辑失败（太旧/被删）只记日志，不阻断新病历流程', async (t) => {
  const ctx = setup(t, { stub: { failEdit: true } });
  await deliver(ctx, hit(1));
  const first = lastSession(ctx.db);

  await deliver(ctx, hit(2));
  const second = lastSession(ctx.db);

  assert.equal(ctx.db.__muteSessions.get(first.session_id).status, 'closed', '编辑失败也要落状态');
  assert.equal(ctx.db.__muteSessions.get(second.session_id).status, 'active');
  assert.equal(ctx.stub.count('sendMessage'), 2, '新病历照发');
  assert.equal(ctx.stub.last('sendMessage').reply_markup.inline_keyboard[0].length, 2, '新病历照样带按钮');
});

// ------------------------------------------------ 7. 容错与幂等

test('加大药量时 restrict 失败：回滚参与记录并给错误 toast', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  ctx.stub.state.failRestrict = true;
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id }));

  assert.equal(ctx.stub.count('restrictChatMember'), 2, '确实尝试过');
  assert.equal(ctx.db.__muteActions.size, 0, '没生效就不记账');
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 300, 'until_ts 不变');
  assert.equal(ctx.stub.count('editMessageText'), 0, '失败不刷新病历');
  assert.match(ctx.stub.last('answerCallbackQuery').text, /失败/);

  // 回滚后同一个人还能重新参与
  ctx.stub.state.failRestrict = false;
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id }));
  assert.equal(ctx.db.__muteActions.size, 1, '失败回滚后应能重新参与');
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 360);
});

test('webhook：message is not modified 视为成功，消息太旧也只记日志，都恒 200', async (t) => {
  const notModified = setup(t, { stub: { editNotModified: true } });
  await deliver(notModified, hit(1));
  const s1 = lastSession(notModified.db);
  const response1 = await worker.fetch(
    webhookRequest(click(s1.session_id, 'dose', { messageId: s1.notice_message_id })),
    notModified.env,
    {},
  );
  assert.equal(response1.status, 200);
  assert.deepEqual(await response1.json(), { ok: true });
  assert.equal(notModified.db.__muteSessions.get(s1.session_id).until_ts, NOW + 360, '未变化也算成功，时长照改');

  const failing = setup(t, { stub: { failEdit: true } });
  await deliver(failing, hit(1));
  const s2 = lastSession(failing.db);
  const callback = click(s2.session_id, 'dose', { messageId: s2.notice_message_id });
  const response2 = await worker.fetch(webhookRequest(callback), failing.env, {});
  assert.equal(response2.status, 200, '编辑失败绝不能把 webhook 变成 500');
  assert.deepEqual(await response2.json(), { ok: true });
  assert.equal(failing.db.__muteSessions.get(s2.session_id).until_ts, NOW + 360, '编辑失败不回滚已生效的时长');
  assert.equal(failing.stub.last('answerCallbackQuery').callback_query_id, callback.callback_query.id, '仍回应了回调');
});

test('answerCallbackQuery 失败（query 过期）也不影响流程与 webhook 200', async (t) => {
  const ctx = setup(t, { stub: { failAnswer: true } });
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  const response = await worker.fetch(
    webhookRequest(click(session.session_id, 'dose', { messageId: session.notice_message_id })),
    ctx.env,
    {},
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 360, '回应失败不影响时长更新');
  assert.equal(ctx.stub.count('editMessageText'), 1, '病历照样刷新');
});

test('非法 callback_data / 不存在的病历 / 跨群病历：只回 toast，零副作用', async (t) => {
  const ctx = setup(t);

  await deliver(ctx, makeCallbackUpdate({ updateId: 31001, queryId: 'cbq-bad', data: 'garbage' }));
  assert.equal(ctx.stub.count('answerCallbackQuery'), 1);
  assert.equal(ctx.stub.count('editMessageText'), 0);
  assert.equal(ctx.stub.count('restrictChatMember'), 0);

  await deliver(ctx, makeCallbackUpdate({ updateId: 31002, queryId: 'cbq-missing', data: 'mz:d:999' }));
  assert.equal(ctx.stub.last('answerCallbackQuery').callback_query_id, 'cbq-missing');
  assert.match(ctx.stub.last('answerCallbackQuery').text, /病历不存在/);

  // 造一张真病历，然后用别的群 id 去点它
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);
  await deliver(ctx, click(session.session_id, 'dose', { chatId: -1007777777777 }));
  assert.match(ctx.stub.last('answerCallbackQuery').text, /不属于本群/);
  assert.equal(ctx.stub.count('restrictChatMember'), 1, '跨群点击不得改动禁言');
  assert.equal(ctx.db.__muteActions.size, 0);
});

test('同一回调 update 重投：幂等（时长只加一次，但仍会回一次 toast）', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  const callback = click(session.session_id, 'dose', { messageId: session.notice_message_id });
  await deliver(ctx, callback);
  const restrictsAfterFirst = ctx.stub.count('restrictChatMember');
  const answersAfterFirst = ctx.stub.count('answerCallbackQuery');

  await deliver(ctx, callback);

  assert.equal(ctx.stub.count('restrictChatMember'), restrictsAfterFirst, '重投不得再加时');
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 360);
  assert.equal(ctx.db.__muteActions.size, 1);
  assert.equal(ctx.stub.count('answerCallbackQuery'), answersAfterFirst + 1, '重投也要回一次 toast，否则客户端一直转圈');
});

// ------------------------------------------------ 8. 疗程算式（5+1分钟 / 5-1分钟）

test('疗程算式：首次仍是 5分钟，加大药量按序号 +1 / +2 / +3（累计 +6），申请出院 -1（累计 -1）', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);
  assert.match(
    ctx.stub.last('sendMessage').text,
    /⏱ <b>疗程<\/b>: 5分钟（10:05 自动出院）/,
    '初始病历（无人点击）保持原样的 5分钟',
  );

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: VISITOR_USER }));
  assert.match(
    ctx.stub.last('editMessageText').text,
    /⏱ <b>疗程<\/b>: 5\+1分钟（10:06 自动出院）/,
    '第 1 个加药：+1 分钟 → 累计 +1，括号时间同步到 10:06',
  );

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: CAROL }));
  assert.match(
    ctx.stub.last('editMessageText').text,
    /⏱ <b>疗程<\/b>: 5\+3分钟（10:08 自动出院）/,
    '第 2 个加药：+2 分钟 → 累计 +3（直到 10:08）',
  );
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 480, '+60 +120 = +180');

  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: DAVE }));
  assert.match(
    ctx.stub.last('editMessageText').text,
    /⏱ <b>疗程<\/b>: 5\+2分钟（10:07 自动出院）/,
    '第 1 个申请出院：-1 分钟 → 净 +2',
  );
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 420, '+60 +120 -60 = +120');
  assert.equal(session.base_text.includes('5+'), false, 'base_text 保持原始模板，不被回写');
});

test('疗程算式：净点击为 0 时回落到 5分钟（一加一减抵消）', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: VISITOR_USER }));
  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: CAROL }));

  const edited = ctx.stub.last('editMessageText');
  assert.equal(
    edited.text,
    `${dosageCard(session.base_text, '5', '10:05')}\n🩺 <b>专家会诊</b>: ${userMention(VISITOR_USER.id, 'Bob Li')}` +
      `\n🏠 <b>患者家属</b>: ${userMention(CAROL.id, 'Carol')}`,
    '净 0 时疗程行回到 5分钟（时间也回到 10:05）',
  );
});

test('疗程算式：出院后仍保留算式并带“患者已出院”，时间落到解禁时刻', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: VISITOR_USER }));
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: CAROL }));
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 480, '前置条件：+60 +120 = +180');

  // 走到 10:07:20（until 只剩 40 秒）：第 1 个申请出院减 60 秒落进 30 秒安全线 → 立即解禁。
  t.mock.timers.setTime((NOW + 440) * 1000);
  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: DAVE }));

  const edited = ctx.stub.last('editMessageText');
  assert.equal(
    edited.text,
    `${dosageCard(session.base_text, '5+2', '10:07')}` +
      `\n🩺 <b>专家会诊</b>: ${userMention(VISITOR_USER.id, 'Bob Li')}、${userMention(CAROL.id, 'Carol')}` +
      `\n🏠 <b>患者家属</b>: ${userMention(DAVE.id, 'Dave')}${DISCHARGED_SUFFIX}`,
    '出院后算式仍保留（净 +3 -1 = +2 → 5+2分钟），时间取解禁时刻',
  );
  assert.deepEqual(edited.reply_markup, { inline_keyboard: [] }, '出院必须撤掉键盘');
  assert.equal(ctx.db.__muteSessions.get(session.session_id).status, 'discharged');
});

test('疗程算式：自定义模板没有“疗程”行时，改写被跳过（原文一字不动）', async (t) => {
  const ctx = setup(t, {
    env: { NOTICE_TEMPLATE: '患者: {user}(<code>{id}</code>)\n因{reason}犯病，禁言{courses}个疗程' },
  });
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id }));

  const edited = ctx.stub.last('editMessageText');
  assert.equal(
    edited.text,
    `${session.base_text}\n🩺 <b>专家会诊</b>: ${userMention(VISITOR_USER.id, 'Bob Li')}`,
    '模板里没有“疗程”行 → 只追加名单行，不凭空插入时间',
  );
  assert.ok(!edited.text.includes('自动出院'), '自定义模板不得被塞进默认模板的文案');
});

// ------------------------------------------------ 9. 按参与序号递增（第 k 个人加减 k 分钟）

/** 第五个群成员（序号递增需要足够多的不同参与者，每人只能参与一次）。 */
const ERIN = { id: 100000005, is_bot: false, first_name: 'Erin' };
/** 第六个群成员。 */
const FRANK = { id: 100000006, is_bot: false, first_name: 'Frank' };

test('序号递增：加大药量第 1/2/3 人分别 +1/+2/+3 分钟，申请出院独立计数 -1/-2', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // until = NOW+300 → 10:05
  const session = lastSession(ctx.db);

  const doseScript = [
    { who: VISITOR_USER, toast: '已加大药量 1 分钟', until: NOW + 360 },
    { who: CAROL, toast: '已加大药量 2 分钟', until: NOW + 480 },
    { who: DAVE, toast: '已加大药量 3 分钟', until: NOW + 660 },
  ];
  for (const step of doseScript) {
    await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: step.who }));
    assert.equal(
      ctx.stub.last('answerCallbackQuery').text,
      step.toast,
      'toast 要回显本次真实加了几分钟',
    );
    assert.equal(
      ctx.db.__muteSessions.get(session.session_id).until_ts,
      step.until,
      '直到时刻按参与序号递增加时',
    );
  }
  // 三个加药人累计 1+2+3 = +6 分钟 → 5+6分钟；until = NOW+660 → 10:11。
  assert.match(ctx.stub.last('editMessageText').text, /⏱ <b>疗程<\/b>: 5\+6分钟（10:11 自动出院）/);

  // 申请出院从自己的第 1 个人开始算：-1 / -2（不与加大药量共用序号）。
  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: ERIN }));
  assert.equal(ctx.stub.last('answerCallbackQuery').text, '已减少 1 分钟住院时间');
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 600);

  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: FRANK }));
  assert.equal(ctx.stub.last('answerCallbackQuery').text, '已减少 2 分钟住院时间');
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 480);
  // 净额 = +6 - (1+2) = +3 → 5+3分钟（until = NOW+480 → 10:08）。
  assert.match(ctx.stub.last('editMessageText').text, /⏱ <b>疗程<\/b>: 5\+3分钟（10:08 自动出院）/);
  assert.deepEqual(ctx.stub.last('editMessageText').reply_markup, buildNoticeKeyboard(session.session_id));

  // until_ts_after 快照要在动作落地后回填成真实值（不能停在插入时的占位 0）。
  const snapshot = (userId) => ctx.db.__muteActions.get(`${session.session_id}|${userId}`).until_ts_after;
  assert.equal(snapshot(VISITOR_USER.id), NOW + 360);
  assert.equal(snapshot(CAROL.id), NOW + 480);
  assert.equal(snapshot(DAVE.id), NOW + 660);
  assert.equal(snapshot(ERIN.id), NOW + 600);
  assert.equal(snapshot(FRANK.id), NOW + 480);
  assert.deepEqual(ctx.db.__unsupported, []);
});

test('序号递增：申请出院的第 1 人减 1 分钟减不够时立即解禁，第 2 人才能减 2 分钟', async (t) => {
  // until = NOW+90：第 1 个人减 60 秒后落进 30 秒安全线 → 立即解禁（第 2 个人随后只能走“已结束”兜底）。
  const ctx = setup(t, { now: NOW });
  const db = ctx.db;
  db.__muteSessions.set(7, {
    session_id: 7,
    chat_id: GROUP_CHAT_ID,
    user_id: TARGET_USER.id,
    notice_chat_id: GROUP_CHAT_ID,
    notice_message_id: 42,
    base_text:
      '👤 <b>患者</b>: Alice(<code>1</code>)\n📋 <b>确诊</b>: 急性 <b>DNS泄露</b> 综合征\n' +
      '💊 <b>医嘱</b>: 禁言1个疗程\n⏱ <b>疗程</b>: 5分钟（10:01 自动出院）',
    until_ts: NOW + 90,
    status: 'active',
    created_at: NOW,
    closed_at: 0,
  });

  await deliver(ctx, click(7, 'discharge', { messageId: 42, from: VISITOR_USER }));
  assert.match(ctx.stub.last('answerCallbackQuery').text, /患者已出院/);
  assert.equal(ctx.db.__muteSessions.get(7).status, 'discharged');
  assert.equal(ctx.db.__muteSessions.get(7).until_ts, NOW, '立即解禁：until_ts 落到解禁时刻');
  // 解禁那一次的 until_ts_after 快照回填成“解禁时刻”（即本次点击后真实生效的 until）。
  assert.equal(ctx.db.__muteActions.get('7|' + VISITOR_USER.id).until_ts_after, NOW);
  assert.match(String(ctx.stub.last('editMessageText').text), /⏱ <b>疗程<\/b>: 5-1分钟（10:00 自动出院）/);
  assert.deepEqual(ctx.stub.last('editMessageText').reply_markup, { inline_keyboard: [] });

  // 第 2 个人再点：会话已 discharged，只走兜底，不得再减时。
  const restrictsBefore = ctx.stub.count('restrictChatMember');
  await deliver(ctx, click(7, 'discharge', { messageId: 42, from: CAROL }));
  assert.equal(ctx.stub.count('restrictChatMember'), restrictsBefore, '已出院不得再改禁言');
  assert.match(ctx.stub.last('answerCallbackQuery').text, /本次会诊已结束/);
  assert.equal(ctx.db.__muteActions.size, 1, '兜底分支不记参与');
});

test('并发重试：CAS 落空后沿用本次用户的步长（第 2 个加药人 +120 秒，不重新算序号）', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // until = NOW+300
  const session = lastSession(ctx.db);

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: VISITOR_USER }));
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 360, '前置条件：第 1 人 +60');

  // 第 2 个加药的人（步长 120 秒）撞上并发：CAS 前库里 until 已被别人推到 420。
  const raced = raceDb(ctx.db, {
    match: isCasSql,
    before: () => {
      ctx.db.__muteSessions.get(session.session_id).until_ts = NOW + 420;
    },
  });
  ctx.env.DB = raced;

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: CAROL }));

  assert.equal(raced.__fired(), 1, '前置条件：并发必须真的注入到 CAS 那一刻');
  assert.equal(lastSession(ctx.db).until_ts, NOW + 540, '重试 = fresh(420) + 本次步长(120)');
  assert.equal(ctx.stub.last('answerCallbackQuery').text, '已加大药量 2 分钟', 'toast 仍是本次的 2 分钟');
  assert.equal(ctx.stub.last('restrictChatMember').until_date, NOW + 540, 'Telegram 侧与库里一致');
  assert.equal(
    ctx.db.__muteActions.get(`${session.session_id}|${CAROL.id}`).until_ts_after,
    NOW + 540,
    '快照回填成重试后真正落地的 until',
  );
});

test('并发重试：申请出院第 2 个人减 120 秒，CAS 落空后仍减 120 秒（不重复也不缩水）', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: VISITOR_USER }));
  assert.equal(ctx.db.__muteSessions.get(session.session_id).until_ts, NOW + 240, '前置条件：第 1 人 -60');

  const raced = raceDb(ctx.db, {
    match: isCasSql,
    before: () => {
      ctx.db.__muteSessions.get(session.session_id).until_ts = NOW + 180;
    },
  });
  ctx.env.DB = raced;

  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: CAROL }));

  assert.equal(raced.__fired(), 1, '前置条件：并发必须真的注入到 CAS 那一刻');
  assert.equal(lastSession(ctx.db).until_ts, NOW + 60, '重试 = fresh(180) - 本次步长(120)');
  assert.equal(ctx.stub.last('answerCallbackQuery').text, '已减少 2 分钟住院时间');
  assert.equal(ctx.stub.last('restrictChatMember').until_date, NOW + 60, 'Telegram 侧与库里一致');
  assert.equal(
    ctx.db.__muteActions.get(`${session.session_id}|${CAROL.id}`).until_ts_after,
    NOW + 60,
    '快照回填成重试后真正落地的 until',
  );
});
