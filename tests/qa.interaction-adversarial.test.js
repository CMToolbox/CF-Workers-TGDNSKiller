/**
 * @file QA 独立验收用例：互动病历的并发时序、边界与容错。
 *
 * 与 tests/integration.interaction.test.js（工程师自测）互补，这里只压三件事：
 * 1) **并发交错**：别人抢先改了 until_ts / 抢先办了出院时，本次请求的最终副作用；
 * 2) **边界**：Telegram「距当前 <30 秒的 until_date 视为永久禁言」这条硬规则；
 * 3) **健壮**：sendMessage 失败、from/message 缺失、患者本人点击、恶意昵称转义。
 *
 * 竞争条件的模拟方式：包一层 D1，在指定 SQL 即将执行前改动内存表（等价于“另一个
 * Worker 请求刚好在这一刻提交了”），从而把“读-改-写”之间的缝隙钉死成确定时序。
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { userMention } from '../src/format.js';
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

/** 上海 2026-12-13 10:00。 */
const NOW = sec('2026-12-13T02:00:00Z');
/** 患者在 Telegram 侧仍是禁言状态（按钮回调里的 getChatMember 检查靠它）。 */
const RESTRICTED_MEMBER = { status: 'restricted', is_member: true };
/** Telegram 规则：until_date 距当前 < 30 秒 = 永久禁言。 */
const TELEGRAM_MIN_SAFE_SECONDS = 30;
/** 出院提示后缀（与 interaction.js 的口径一致）。 */
const DISCHARGED_SUFFIX = '\n\n🏥 <b>患者已出院</b>';

/** 记录哪些测试上下文已经启用过 Date mock。 */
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
 * 建立隔离环境。
 * @param {import('node:test').TestContext} t 测试上下文。
 * @param {Object} [options] 选项。
 * @param {number} [options.now] 冻结时刻。
 * @param {Record<string, any>} [options.stub] Telegram stub 开关。
 * @returns {{db: any, stub: any, env: any, cfg: any}} 夹具。
 */
function setup(t, options = {}) {
  freezeTime(t, options.now ?? NOW);
  const db = createFakeDb();
  const stub = createTelegramStub({ targetMember: RESTRICTED_MEMBER, ...(options.stub ?? {}) });
  t.after(() => stub.restore());
  const env = makeEnv(db);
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
 * @param {number} index 序号。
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

/** 回调 update_id / query id 自增计数。 */
let clickSeq = 0;

/**
 * 一次按钮点击。
 * @param {number} sessionId 病历会话 id。
 * @param {'dose'|'discharge'} action 动作。
 * @param {Record<string, any>} [overrides] 覆盖项。
 * @returns {Record<string, any>} callback update。
 */
function click(sessionId, action, overrides = {}) {
  clickSeq += 1;
  return makeCallbackUpdate({
    updateId: 30000 + clickSeq,
    queryId: `qa-cbq-${clickSeq}`,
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
 * 包一层 D1，在匹配的 SQL 即将 `run()` 之前插入一笔“并发提交”。
 * @param {any} db 假 D1。
 * @param {Object} hook 钩子。
 * @param {(sql: string) => boolean} hook.match 命中判断。
 * @param {(args: unknown[]) => void} hook.before 抢先改动。
 * @returns {any} 包装后的 D1。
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
              // 只注入一次：重试后的第二次 CAS 不能再被篡改，否则测的就不是重试分支了。
              if (fired === 0 && match(String(sql))) {
                fired += 1;
                before(args);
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
const CAS_SQL = (sql) => sql.includes('UPDATE mute_sessions SET until_ts = ? WHERE session_id = ? AND status');

/**
 * 最终 Telegram 侧的禁言状态：最后一次 restrictChatMember 带 until_date 视为“仍被禁言”。
 * @param {any} stub Telegram stub。
 * @returns {{muted: boolean, untilDate: number}} 判定结果。
 */
function telegramSideState(stub) {
  const restricts = stub.payloads('restrictChatMember');
  if (restricts.length === 0) return { muted: false, untilDate: 0 };
  const last = restricts[restricts.length - 1];
  const until = Number(last.until_date);
  if (last.until_date === undefined || !Number.isFinite(until)) return { muted: false, untilDate: 0 };
  return { muted: true, untilDate: Math.trunc(until) };
}

// ------------------------------------------------ 1. Telegram 30 秒永久禁言红线

test('边界：加大药量被日界截断后，until_date 距当前仍必须 >= 30 秒（否则 Telegram 判永久禁言）', async (t) => {
  // 23:54:45 命中 -> 5 分钟档 -> until = 23:59:45（精确落在日界前 14 秒，未被截断）。
  const createdAt = sec('2026-12-13T15:54:45Z');
  const ctx = setup(t, { now: createdAt });
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);
  const dayEnd = sec('2026-12-13T15:59:59Z');
  assert.equal(session.until_ts, sec('2026-12-13T15:59:45Z'), '前置条件：until 必须严格小于日界');

  // 23:59:35：患者只剩 10 秒就自动出院时有人点了「加大药量」。
  const clickedAt = sec('2026-12-13T15:59:35Z');
  t.mock.timers.setTime(clickedAt * 1000);
  const restrictsBeforeClick = ctx.stub.count('restrictChatMember');
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id }));

  const afterClick = ctx.stub.payloads('restrictChatMember').slice(restrictsBeforeClick);
  assert.equal(afterClick.length, 1, `前置条件：点击后应恰好下发一次 restrictChatMember，实际 ${afterClick.length} 次`);
  const payload = afterClick[0];
  const delta = Number(payload.until_date) - clickedAt;
  assert.ok(
    delta >= TELEGRAM_MIN_SAFE_SECONDS,
    `restrictChatMember 的 until_date 距当前仅 ${delta}s（<30s），Telegram 会当成永久禁言；` +
      `until_date=${payload.until_date}, now=${clickedAt}, 日界=${dayEnd}`,
  );
});

// ------------------------------------------------ 2. 并发：与「申请出院」竞态

test('并发：加大药量期间患者已被别人办出院，不得在解禁之后再把人禁言回去', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);
  assert.equal(session.until_ts, NOW + 300);
  const restrictsAfterHit = ctx.stub.count('restrictChatMember');

  // 读-改-写缝隙：本次请求已读到 until=NOW+300 之后，另一人点了「申请出院」并完成提交。
  const dischargedAt = NOW + 270;
  const raced = raceDb(ctx.db, {
    match: CAS_SQL,
    before: () => {
      const row = ctx.db.__muteSessions.get(session.session_id);
      row.status = 'discharged';
      row.until_ts = dischargedAt;
      row.closed_at = dischargedAt;
    },
  });
  ctx.env.DB = raced;

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id }));

  assert.equal(raced.__fired(), 1, '前置条件：并发必须真的被注入到 CAS 那一刻');
  const state = telegramSideState(ctx.stub);
  assert.equal(
    state.muted,
    false,
    `会话已 discharged（病历已标“患者已出院”且按钮已撤），但 Telegram 侧最后一次 restrictChatMember` +
      `仍带 until_date=${state.untilDate}（now=${NOW}）——患者被留在禁言状态且没有任何入口能再解禁它。` +
      `restrictChatMember 次数=${ctx.stub.count('restrictChatMember')}（命中时 ${restrictsAfterHit}）`,
  );
});

test('并发：申请出院（减时分支）期间患者已被别人办出院，不得再把人禁言回去', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // until = NOW+300
  const session = lastSession(ctx.db);
  assert.equal(session.until_ts, NOW + 300);

  const dischargedAt = NOW + 240;
  const raced = raceDb(ctx.db, {
    match: CAS_SQL,
    before: () => {
      const row = ctx.db.__muteSessions.get(session.session_id);
      row.status = 'discharged';
      row.until_ts = dischargedAt;
      row.closed_at = dischargedAt;
    },
  });
  ctx.env.DB = raced;

  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id }));

  assert.equal(raced.__fired(), 1, '前置条件：并发必须真的被注入到 CAS 那一刻');
  const state = telegramSideState(ctx.stub);
  assert.equal(
    state.muted,
    false,
    `会话已 discharged，但最后一次 restrictChatMember 仍带 until_date=${state.untilDate}（now=${NOW}），` +
      '患者被重新禁言且病历已撤按钮，线上无法自愈。',
  );
});

// ------------------------------------------------ 3. 并发：重试分支（现有测试空白）

test('并发：两人同时点「加大药量」，重试分支要把两次 +60 都算上（until_ts 与调用一致）', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  const raced = raceDb(ctx.db, {
    match: CAS_SQL,
    before: () => {
      // 另一位会诊者的 +60 刚好先提交。
      const row = ctx.db.__muteSessions.get(session.session_id);
      row.until_ts = NOW + 360;
    },
  });
  ctx.env.DB = raced;

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id }));

  assert.equal(raced.__fired(), 1, 'CAS 确实撞过一次');
  assert.equal(lastSession(ctx.db).until_ts, NOW + 420, '两次 +60 都要落到库里');
  const state = telegramSideState(ctx.stub);
  assert.equal(state.muted, true);
  assert.equal(state.untilDate, NOW + 420, 'Telegram 侧必须与库里一致');
  assert.match(ctx.stub.last('answerCallbackQuery').text, /已加大药量/);
  assert.equal(ctx.db.__muteActions.size, 1, '同一人只记一次');
});

test('并发：两人同时点「申请出院」，重试分支要叠加减时（不允许少减或多减）', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  const raced = raceDb(ctx.db, {
    match: CAS_SQL,
    before: () => {
      const row = ctx.db.__muteSessions.get(session.session_id);
      row.until_ts = NOW + 240; // 对方已减过一次
    },
  });
  ctx.env.DB = raced;

  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id }));

  assert.equal(raced.__fired(), 1, 'CAS 确实撞过一次');
  assert.equal(lastSession(ctx.db).until_ts, NOW + 180, '两次 -60 都要落到库里');
  const restricts = ctx.stub.payloads('restrictChatMember');
  const lastUntil = restricts[restricts.length - 1].until_date;
  assert.equal(lastUntil, NOW + 180, 'Telegram 侧必须与库里一致');
  assert.ok(!String(ctx.stub.last('editMessageText').text).includes('患者已出院'), '还没到出院线，不能打出院提示');
});

// ------------------------------------------------ 4. 重试分支的“不谎报”

test('容错：加大药量重试时 Telegram 调用失败，不得回“已加大药量”的成功提示（需求 9）', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  // 第 1 次 = 违规命中的首次禁言；第 2 次 = 本次点击的首次尝试；第 3 次 = CAS 落空后的重试。
  let restrictCalls = 0;
  const innerFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/restrictChatMember')) {
      restrictCalls += 1;
      if (restrictCalls === 3) {
        return new Response(
          JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: not enough rights to restrict/unrestrict chat member' }),
          { status: 400 },
        );
      }
    }
    return innerFetch(url, init);
  };
  t.after(() => {
    globalThis.fetch = innerFetch;
  });

  const raced = raceDb(ctx.db, {
    match: CAS_SQL,
    before: () => {
      const row = ctx.db.__muteSessions.get(session.session_id);
      row.until_ts = NOW + 360; // 别人先加了 1 分钟
    },
  });
  ctx.env.DB = raced;

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id }));

  assert.equal(restrictCalls, 3, '前置条件：重试那次 restrictChatMember 确实发过并失败');
  const toast = String(ctx.stub.last('answerCallbackQuery').text);
  assert.match(toast, /失败/, `重试没落地就必须回错误 toast，实际「${toast}」`);
  assert.equal(ctx.db.__muteActions.size, 0, '没生效就不记账：参与记录必须回滚');
  assert.equal(ctx.stub.count('editMessageText'), 0, '失败不刷新病历');

  // 已知取舍：DB 回到点击前的值，Telegram 停在 re-sync 过的值，偏差不得大于一个步长。
  const dbUntil = lastSession(ctx.db).until_ts;
  const tgUntil = Number(ctx.stub.last('restrictChatMember').until_date);
  assert.ok(
    tgUntil - dbUntil <= 60,
    `Telegram 侧最多只能比 DB 多禁一个步长（60s），实际 DB=${dbUntil}, Telegram=${tgUntil}`,
  );
});

// ------------------------------------------------ 5. 健壮性

test('容错：病历消息发送失败时会话必须被关闭，后续点击只走“会诊已结束”，不留 active 孤儿会话', async (t) => {
  const ctx = setup(t);
  const innerFetch = globalThis.fetch;
  let failNotice = true;
  globalThis.fetch = async (url, init) => {
    if (failNotice && String(url).endsWith('/sendMessage')) {
      return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }), {
        status: 400,
      });
    }
    return innerFetch(url, init);
  };
  t.after(() => {
    globalThis.fetch = innerFetch;
  });

  await deliver(ctx, hit(1));
  failNotice = false;

  const session = lastSession(ctx.db);
  assert.equal(session.notice_message_id, 0, '前置条件：消息没发出去');
  assert.equal(session.status, 'closed', '没挂上消息的会话必须立刻关掉，不能留 active');
  assert.equal(lastSession(ctx.db).status, 'closed');

  // 孤儿会话残留也无法被点击改动时间
  const restrictsAfterHit = ctx.stub.count('restrictChatMember');
  await deliver(ctx, click(session.session_id, 'dose', { messageId: 42 }));
  assert.equal(ctx.stub.count('restrictChatMember'), restrictsAfterHit, '已关闭会话不得再改时长');
  assert.equal(lastSession(ctx.db).until_ts, NOW + 300);
});

test('健壮：患者本人也可以点按钮（需求为全员可点），且只能参与一次', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: TARGET_USER }));
  assert.equal(lastSession(ctx.db).until_ts, NOW + 360, '患者本人点击同样生效');

  const before = ctx.stub.count('restrictChatMember');
  await deliver(ctx, click(session.session_id, 'discharge', { messageId: session.notice_message_id, from: TARGET_USER }));
  assert.equal(ctx.stub.count('restrictChatMember'), before, '患者本人也不能参与第二次');
  assert.match(ctx.stub.last('answerCallbackQuery').text, /您已加大药量/);
});

test('安全：昵称含 HTML 特殊字符时名单行必须转义（不能把病历 HTML 打崩）', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  const evil = { id: 100000009, is_bot: false, first_name: '<b>A&B', last_name: '"x"' };
  await deliver(ctx, click(session.session_id, 'dose', { messageId: session.notice_message_id, from: evil }));

  const text = ctx.stub.last('editMessageText').text;
  assert.ok(!text.includes('<b>A&B'), '原始尖括号与裸 & 不得出现在正文里');
  assert.ok(text.includes(userMention(evil.id, '<b>A&B "x"')), '名单里必须是转义后的 userMention');
  assert.ok(text.includes('&lt;b&gt;A&amp;B &quot;x&quot;'), '转义实体要与 format.escapeHtml 一致');
});

test('健壮：callback_query 缺 from / 缺 message 时只回 toast，零副作用', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);
  const before = {
    restrict: ctx.stub.count('restrictChatMember'),
    edit: ctx.stub.count('editMessageText'),
    actions: ctx.db.__muteActions.size,
  };

  const noFrom = click(session.session_id, 'dose', { messageId: session.notice_message_id });
  noFrom.callback_query.from = undefined;
  await deliver(ctx, noFrom);
  assert.equal(ctx.stub.last('answerCallbackQuery').callback_query_id, noFrom.callback_query.id, '必须回应回调');
  assert.equal(ctx.stub.last('answerCallbackQuery').text, '无效操作');

  const noMessage = click(session.session_id, 'dose');
  noMessage.callback_query.message = undefined;
  await deliver(ctx, noMessage);
  assert.equal(ctx.stub.last('answerCallbackQuery').text, '无效操作');

  assert.equal(ctx.stub.count('restrictChatMember'), before.restrict, '不得改动禁言');
  assert.equal(ctx.stub.count('editMessageText'), before.edit, '不得刷新病历');
  assert.equal(ctx.db.__muteActions.size, before.actions, '不得记参与');
  assert.equal(lastSession(ctx.db).until_ts, NOW + 300);
});

test('边界：出院阈值卡在 now+30 —— 等于阈值立即解禁，多 1 秒则仍走改 until_date', async (t) => {
  // until=NOW+300；now=NOW+210 => reduced=NOW+240=now+30 => 立即解禁。
  const liftCtx = setup(t);
  await deliver(liftCtx, hit(1));
  const liftSession = lastSession(liftCtx.db);
  t.mock.timers.setTime((NOW + 210) * 1000);
  await deliver(liftCtx, click(liftSession.session_id, 'discharge', { messageId: liftSession.notice_message_id }));
  const liftPayloads = liftCtx.stub.payloads('restrictChatMember');
  assert.equal(liftPayloads[liftPayloads.length - 1].until_date, undefined, 'reduced == now+30 必须走立即解禁');
  assert.equal(lastSession(liftCtx.db).status, 'discharged');
  assert.deepEqual(liftCtx.stub.last('editMessageText').reply_markup, { inline_keyboard: [] });

  // now=NOW+209 => reduced=NOW+240=now+31 => 仍走 restrict（安全阈值之上）。
  const reduceCtx = setup(t);
  await deliver(reduceCtx, hit(1));
  const reduceSession = lastSession(reduceCtx.db);
  t.mock.timers.setTime((NOW + 209) * 1000);
  await deliver(reduceCtx, click(reduceSession.session_id, 'discharge', { messageId: reduceSession.notice_message_id }));
  const reducePayloads = reduceCtx.stub.payloads('restrictChatMember');
  assert.equal(reducePayloads[reducePayloads.length - 1].until_date, NOW + 240, 'reduced == now+31 走改 until_date');
  assert.equal(lastSession(reduceCtx.db).status, 'active');
  assert.ok(!String(reduceCtx.stub.last('editMessageText').text).includes('患者已出院'));
});

// ------------------------------------------------ 6. Round 2 新增：并发修好后的新分支

test('并发：旧病历被新病历顶掉后有人点旧按钮，不得把新病历更长的禁言改短', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1)); // 旧病历 S1：until = NOW+300
  const old = lastSession(ctx.db);

  // 读-改-写缝隙：同一患者又违规了一次 —— S1 被 closed，新的 S2 把患者禁言到 NOW+610。
  const raced = raceDb(ctx.db, {
    match: CAS_SQL,
    before: () => {
      const row = ctx.db.__muteSessions.get(old.session_id);
      row.status = 'closed';
      row.closed_at = NOW;
      ctx.db.__muteSessions.set(999, {
        session_id: 999,
        chat_id: GROUP_CHAT_ID,
        user_id: TARGET_USER.id,
        notice_chat_id: GROUP_CHAT_ID,
        notice_message_id: 77,
        base_text: old.base_text,
        until_ts: NOW + 610,
        status: 'active',
        created_at: NOW,
        closed_at: 0,
      });
    },
  });
  ctx.env.DB = raced;

  await deliver(ctx, click(old.session_id, 'dose', { messageId: old.notice_message_id }));

  assert.equal(raced.__fired(), 1, '前置条件：并发必须真的被注入到 CAS 那一刻');
  const state = telegramSideState(ctx.stub);
  assert.equal(
    state.untilDate,
    NOW + 610,
    `旧病历 until+60=${NOW + 360} 不能覆盖新病历的 ${NOW + 610}；最终 Telegram 侧 until_date=${state.untilDate}`,
  );
  assert.equal(ctx.db.__muteSessions.get(old.session_id).status, 'closed', '旧病历状态不变');
  assert.equal(ctx.db.__muteSessions.get(999).until_ts, NOW + 610, '新病历时长不受旧卡片点击影响');
  assert.match(ctx.stub.last('answerCallbackQuery').text, /本次会诊已结束/);
  assert.ok(String(ctx.stub.last('editMessageText').text).endsWith(DISCHARGED_SUFFIX), '旧卡片收尾成“已出院”');
});

test('安全：匿名管理员点击时用 sender_chat.title 显示，且标题里的 HTML 仍被转义', async (t) => {
  const ctx = setup(t);
  await deliver(ctx, hit(1));
  const session = lastSession(ctx.db);

  const anonymousAdmin = { id: 1087968824, is_bot: true, first_name: 'Group', username: 'GroupAnonymousBot' };
  const update = click(session.session_id, 'dose', {
    messageId: session.notice_message_id,
    from: anonymousAdmin,
  });
  update.callback_query.message.sender_chat = { id: GROUP_CHAT_ID, type: 'supergroup', title: 'DNS <b>&病房' };
  await deliver(ctx, update);

  const text = String(ctx.stub.last('editMessageText').text);
  assert.ok(!text.includes('GroupAnonymousBot'), '不能把 GroupAnonymousBot 当人名展示');
  assert.ok(!text.includes('DNS <b>&病房'), '标题里的 HTML 必须被转义');
  assert.ok(text.includes(userMention(anonymousAdmin.id, 'DNS <b>&病房')), '名单里是转义后的标题');
  assert.equal([...ctx.db.__muteActions.values()][0].user_name, 'DNS <b>&病房', '库里存的是未转义原值，渲染时才转义');
});
