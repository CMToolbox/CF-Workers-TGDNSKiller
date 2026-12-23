/**
 * @file 测试替身与夹具（零依赖，仅用 node:test / node:assert）。
 *
 * 三个替身：
 * 1) createFakeDb()        —— 内存版 D1，只实现本项目用到的 SQL 语义；
 * 2) createTelegramStub()  —— 接管 globalThis.fetch，模拟 api.telegram.org；
 * 3) createHarness()       —— env / update 构造器 + 冻结时间的组合夹具。
 *
 * 设计取舍：D1 替身“理解语义而不是理解 SQL 文本”，因此 SQL 里列顺序、
 * 缩进、RETURNING 写法变动都不会误伤；未支持的 SQL 会记录到 __unsupported，
 * 便于失败时一眼看出是替身没跟上还是被测代码真的错了。
 */

/** 测试用 Bot Token（故意带特征串，方便断言状态页不泄漏）。 */
export const BOT_TOKEN = '555000:TEST-TOKEN-do-not-print-me';

/** 测试用 bot 自身 user id。 */
export const BOT_ID = 777000;

/** 目标群 chat id。 */
export const GROUP_CHAT_ID = -1001234567890;

/** 违规用户。 */
export const TARGET_USER = {
  id: 100000001,
  is_bot: false,
  first_name: 'Alice',
  last_name: 'Wu',
  username: 'william_wu',
};

/** 规格里给出的提醒文案模板（默认值）。 */
export const NOTICE_TEMPLATE = '患者: {user}(<code>{id}</code>)\n因{reason}犯病，禁言{courses}个疗程';

/**
 * 把 ISO 时间串转成 unix 秒。
 * @param {string} iso ISO 8601 时间串。
 * @returns {number} unix 秒。
 */
export function sec(iso) {
  return Math.floor(Date.parse(iso) / 1000);
}

/**
 * JS Date -> unix 秒（与 time.js 的 unixSeconds 同口径）。
 * @param {Date} date 时间对象。
 * @returns {number} unix 秒。
 */
export function dateSec(date) {
  return Math.floor(date.getTime() / 1000);
}

/** 归一化 SQL：压缩空白，便于前缀匹配。 */
function normalizeSql(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

/**
 * 创建内存版 D1。
 *
 * 覆盖本项目全部语句：
 * - `INSERT INTO violations ... ON CONFLICT ... RETURNING count`（first）
 * - `SELECT count FROM violations ...`（first，RETURNING 回退）
 * - `INSERT OR IGNORE INTO handled_updates ...`（run，靠 meta.changes 表达去重）
 * - `SELECT COALESCE(SUM(count),0) ...`（first，当日合计）
 * - `SELECT user_id ... FROM violations ...`（all，当日排行）
 * - `DELETE FROM violations ...`（run）
 * - `SELECT 1 AS ok`（first，探活）
 * - 互动病历（0002）：mute_sessions / mute_actions 的建会话、回填消息 id、
 *   CAS 更新 until_ts、出院/关闭、参与记录 INSERT OR IGNORE（主键冲突 => changes=0）。
 *
 * @returns {any} 伪 D1Database，附 __violations / __handled / __unsupported 供断言。
 */
export function createFakeDb() {
  /** @type {Map<string, any>} `${chat}|${user}|${day}` -> 违规行 */
  const violations = new Map();
  /** @type {Set<number>} 已抢占的 update_id */
  const handled = new Set();
  /** @type {Map<number, any>} session_id -> 病历会话行 */
  const muteSessions = new Map();
  /** @type {Map<string, any>} `${session_id}|${user_id}` -> 参与记录行（主键即唯一约束） */
  const muteActions = new Map();
  /** @type {string[]} 未支持的 SQL（正常情况下应为空） */
  const unsupported = [];
  /** AUTOINCREMENT 模拟。 */
  let nextSessionId = 0;

  /** 违规行自增（等价于 ON CONFLICT DO UPDATE SET count = count + 1）。 */
  function upsertViolation(args) {
    const key = `${args[0]}|${args[1]}|${args[2]}`;
    const prev = violations.get(key);
    const next = prev === undefined ? 1 : prev.count + 1;
    violations.set(key, {
      chat_id: Number(args[0]),
      user_id: Number(args[1]),
      day: String(args[2]),
      count: next,
      user_name: args[3] === undefined ? null : args[3],
      username: args[4] === undefined ? null : args[4],
      first_seen: prev === undefined ? Number(args[5]) : prev.first_seen,
      last_seen: Number(args[6]),
    });
    return { count: next };
  }

  /** 汇总某群某日。 */
  function summarize(chatId, day) {
    let total = 0;
    let users = 0;
    for (const row of violations.values()) {
      if (row.chat_id === Number(chatId) && row.day === String(day)) {
        total += row.count;
        users += 1;
      }
    }
    return { total, users };
  }

  function runFirst(sql, args) {
    if (sql.startsWith('INSERT INTO violations')) return upsertViolation(args);
    if (sql.startsWith('SELECT count FROM violations')) {
      const row = violations.get(`${args[0]}|${args[1]}|${args[2]}`);
      return row === undefined ? null : { count: row.count };
    }
    if (sql.startsWith('SELECT COALESCE(SUM(count)')) return summarize(args[0], args[1]);
    if (/^SELECT 1(?: AS ok)?$/i.test(sql)) return { ok: 1 };
    if (sql.includes('FROM mute_sessions WHERE session_id = ?')) {
      const row = muteSessions.get(Number(args[0]));
      return row === undefined ? null : { ...row };
    }
    unsupported.push(`first(): ${sql}`);
    throw new Error(`fake D1: unsupported first() SQL: ${sql}`);
  }

  function runRun(sql, args) {
    if (/^INSERT OR IGNORE INTO handled_updates/i.test(sql)) {
      const updateId = Number(args[0]);
      if (handled.has(updateId)) return { success: true, meta: { changes: 0 } };
      handled.add(updateId);
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith('DELETE FROM violations')) {
      let changes = 0;
      for (const [key, row] of violations) {
        const sameChatUser = row.chat_id === Number(args[0]) && row.user_id === Number(args[1]);
        const sameDay = args.length < 3 || row.day === String(args[2]);
        if (sameChatUser && sameDay) {
          violations.delete(key);
          changes += 1;
        }
      }
      return { success: true, meta: { changes } };
    }
    // ---------------- 互动病历（0002）
    if (sql.startsWith('INSERT INTO mute_sessions')) {
      nextSessionId += 1;
      muteSessions.set(nextSessionId, {
        session_id: nextSessionId,
        chat_id: Number(args[0]),
        user_id: Number(args[1]),
        notice_chat_id: Number(args[2]),
        notice_message_id: 0,
        base_text: String(args[3]),
        until_ts: Number(args[4]),
        status: 'active',
        created_at: Number(args[5]),
        closed_at: 0,
      });
      return { success: true, meta: { changes: 1, last_row_id: nextSessionId } };
    }
    if (sql.startsWith('UPDATE mute_sessions SET notice_message_id')) {
      const row = muteSessions.get(Number(args[1]));
      if (row === undefined) return { success: true, meta: { changes: 0 } };
      row.notice_message_id = Number(args[0]);
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE mute_sessions SET until_ts = ?, status = 'discharged'")) {
      const row = muteSessions.get(Number(args[2]));
      if (row === undefined || row.status !== 'active') return { success: true, meta: { changes: 0 } };
      row.until_ts = Number(args[0]);
      row.status = 'discharged';
      row.closed_at = Number(args[1]);
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith('UPDATE mute_sessions SET until_ts = ? WHERE session_id = ? AND status')) {
      const row = muteSessions.get(Number(args[1]));
      if (row === undefined || row.status !== 'active' || row.until_ts !== Number(args[2])) {
        return { success: true, meta: { changes: 0 } };
      }
      row.until_ts = Number(args[0]);
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith('UPDATE mute_sessions SET status = ?')) {
      const row = muteSessions.get(Number(args[2]));
      if (row === undefined || row.status !== 'active') return { success: true, meta: { changes: 0 } };
      row.status = String(args[0]);
      row.closed_at = Number(args[1]);
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith('INSERT OR IGNORE INTO mute_actions')) {
      const sessionId = Number(args[0]);
      const userId = Number(args[1]);
      const key = `${sessionId}|${userId}`;
      if (muteActions.has(key)) return { success: true, meta: { changes: 0 } };
      muteActions.set(key, {
        session_id: sessionId,
        user_id: userId,
        action: String(args[2]),
        user_name: args[3] === undefined ? null : String(args[3]),
        username: args[4] === undefined ? null : String(args[4]),
        until_ts_after: Number(args[5]),
        created_at: Number(args[6]),
      });
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith('UPDATE mute_actions SET until_ts_after = ?')) {
      const key = `${Number(args[1])}|${Number(args[2])}`;
      const row = muteActions.get(key);
      if (row === undefined || row.action !== String(args[3])) return { success: true, meta: { changes: 0 } };
      row.until_ts_after = Number(args[0]);
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith('DELETE FROM mute_actions')) {
      const key = `${Number(args[0])}|${Number(args[1])}`;
      const row = muteActions.get(key);
      if (row === undefined || (args.length > 2 && row.action !== String(args[2]))) {
        return { success: true, meta: { changes: 0 } };
      }
      muteActions.delete(key);
      return { success: true, meta: { changes: 1 } };
    }
    unsupported.push(`run(): ${sql}`);
    throw new Error(`fake D1: unsupported run() SQL: ${sql}`);
  }

  function runAll(sql, args) {
    if (/^SELECT user_id\b.* FROM violations/i.test(sql)) {
      const limit = Number(args[2]);
      const rows = [...violations.values()]
        .filter((row) => row.chat_id === Number(args[0]) && row.day === String(args[1]))
        .sort((a, b) => b.count - a.count || b.last_seen - a.last_seen)
        .slice(0, Number.isFinite(limit) ? limit : 20);
      return { results: rows, success: true };
    }
    if (sql.includes('FROM mute_sessions WHERE chat_id = ?')) {
      const rows = [...muteSessions.values()]
        .filter((row) => row.chat_id === Number(args[0]) && row.user_id === Number(args[1]) && row.status === 'active')
        .sort((a, b) => a.session_id - b.session_id);
      return { results: rows, success: true };
    }
    if (sql.includes('FROM mute_actions WHERE session_id = ?')) {
      // Map 迭代顺序 = 插入顺序；V8 的 sort 稳定，created_at 相同也能保持点击顺序。
      const rows = [...muteActions.values()]
        .filter((row) => row.session_id === Number(args[0]))
        .sort((a, b) => a.created_at - b.created_at);
      return { results: rows, success: true };
    }
    unsupported.push(`all(): ${sql}`);
    throw new Error(`fake D1: unsupported all() SQL: ${sql}`);
  }

  /** 构造可链式 bind 的 statement。 */
  function statement(sql, args = []) {
    return {
      bind: (...next) => statement(sql, next),
      first: async () => runFirst(sql, args),
      run: async () => runRun(sql, args),
      all: async () => runAll(sql, args),
    };
  }

  return {
    prepare: (sql) => statement(normalizeSql(sql)),
    /** 直接看表内容。 */
    __violations: violations,
    /** 直接看 update 去重集合。 */
    __handled: handled,
    /** 互动病历会话表（session_id -> 行）。 */
    __muteSessions: muteSessions,
    /** 互动病历参与记录表（`${sessionId}|${userId}` -> 行）。 */
    __muteActions: muteActions,
    /** 未支持的 SQL 列表。 */
    __unsupported: unsupported,
    /** 取某用户某日的违规行。 */
    __row: (chatId, userId, day) => violations.get(`${chatId}|${userId}|${day}`) ?? null,
    /** 取全部行。 */
    __rows: () => [...violations.values()],
    /** 当日汇总。 */
    __summary: (chatId, day) => summarize(chatId, day),
  };
}

/**
 * 创建 Telegram Bot API stub 并接管 globalThis.fetch。
 *
 * @param {Object} [options] 行为开关。
 * @param {number} [options.botId] getMe 返回的 bot id。
 * @param {any} [options.botMember] getChatMember 对 bot 自身的返回（可为函数）。
 * @param {any} [options.targetMember] getChatMember 对其他用户的返回（可为函数）。
 * @param {boolean} [options.failDelete] deleteMessage 是否恒失败。
 * @param {boolean} [options.failRestrict] restrictChatMember 是否恒失败。
 * @param {boolean} [options.failGetChatMember] getChatMember 是否网络层失败。
 * @param {boolean} [options.failEdit] editMessageText 是否恒失败（消息太旧/无权编辑）。
 * @param {boolean} [options.editNotModified] editMessageText 是否返回 400 message is not modified。
 * @param {boolean} [options.failAnswer] answerCallbackQuery 是否恒失败（query 过期）。
 * @returns {any} stub 控制器。
 */
export function createTelegramStub(options = {}) {
  /** @type {Array<{method: string, payload: any}>} */
  const calls = [];
  const state = {
    botId: options.botId ?? BOT_ID,
    botMember: options.botMember ?? { status: 'creator' },
    targetMember: options.targetMember ?? { status: 'member' },
    failDelete: options.failDelete === true,
    failRestrict: options.failRestrict === true,
    failGetChatMember: options.failGetChatMember === true,
    failEdit: options.failEdit === true,
    editNotModified: options.editNotModified === true,
    failAnswer: options.failAnswer === true,
    /** sendMessage 的 message_id 自增序列（多张病历要能区分消息）。 */
    nextMessageId: 42,
  };

  const originalFetch = globalThis.fetch;
  const okBody = (result) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const errBody = (code, description, parameters) =>
    new Response(
      JSON.stringify({
        ok: false,
        error_code: code,
        description,
        ...(parameters === undefined ? {} : { parameters }),
      }),
      { status: code >= 400 && code < 600 ? code : 400 },
    );

  globalThis.fetch = async (url, init) => {
    const method = String(url).split('/').pop();
    let payload = {};
    if (init !== undefined && typeof init.body === 'string') {
      payload = JSON.parse(init.body);
    }
    calls.push({ method, payload });

    if (method === 'getMe') {
      return okBody({ id: state.botId, is_bot: true, first_name: 'Killer', username: 'killer_bot' });
    }
    if (method === 'getChatMember') {
      if (state.failGetChatMember) return errBody(400, 'Bad Request: chat not found');
      const isSelf = Number(payload.user_id) === state.botId;
      const answer = isSelf ? state.botMember : state.targetMember;
      return okBody(typeof answer === 'function' ? answer(payload) : answer);
    }
    if (method === 'deleteMessage') {
      if (state.failDelete) return errBody(400, 'Bad Request: message to delete not found');
      return okBody(true);
    }
    if (method === 'restrictChatMember') {
      if (state.failRestrict) {
        return errBody(400, 'Bad Request: not enough rights to restrict/unrestrict chat member');
      }
      return okBody(true);
    }
    if (method === 'sendMessage') return okBody({ message_id: state.nextMessageId++ });
    if (method === 'answerCallbackQuery') {
      if (state.failAnswer) return errBody(400, 'Bad Request: query is too old and response timeout expired');
      return okBody(true);
    }
    if (method === 'editMessageText') {
      if (state.editNotModified) {
        return errBody(400, 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same');
      }
      if (state.failEdit) return errBody(400, "Bad Request: message can't be edited");
      return okBody({ message_id: Number(payload.message_id) });
    }
    if (method === 'getWebhookInfo') return okBody({ url: 'https://example.workers.dev/' });
    if (method === 'setWebhook' || method === 'deleteWebhook') return okBody(true);
    return errBody(404, `Not Found: method ${method}`);
  };

  return {
    calls,
    state,
    /** 取某方法的全部 payload。 */
    payloads: (method) => calls.filter((c) => c.method === method).map((c) => c.payload),
    /** 取某方法的调用次数。 */
    count: (method) => (method === undefined ? calls.length : calls.filter((c) => c.method === method).length),
    /** 取最后一次某方法的 payload。 */
    last: (method) => {
      const list = calls.filter((c) => c.method === method);
      return list.length === 0 ? null : list[list.length - 1].payload;
    },
    /** 管理类动作（删/禁/提醒）总次数，用于“零动作”断言。 */
    actionCalls: () => calls.filter((c) => ['deleteMessage', 'restrictChatMember', 'sendMessage'].includes(c.method)),
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

/**
 * 捕获 console 输出（避免预期内的 warn/error 淹没测试输出，同时保留排查线索）。
 * @returns {{entries: Array<{level: string, text: string}>, restore: () => void}} 捕获器。
 */
export function captureConsole() {
  const entries = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ['log', 'warn', 'error']) {
    console[level] = (...args) => {
      entries.push({ level, text: args.map((arg) => String(arg)).join(' ') });
    };
  }
  return {
    entries,
    restore: () => {
      console.log = saved.log;
      console.warn = saved.warn;
      console.error = saved.error;
    },
  };
}

/**
 * 构造 Worker env。
 * @param {any} db 伪 D1。
 * @param {Record<string, unknown>} [overrides] 覆盖项。
 * @returns {Record<string, unknown>} env。
 */
export function makeEnv(db, overrides = {}) {
  return {
    DB: db,
    BOT_TOKEN,
    KEYWORD_PATTERN: 'DNS泄露',
    KEYWORD_FLAGS: 'i',
    TZ_NAME: 'Asia/Shanghai',
    // 缓存置 0：让每个用例的权限检查互相独立。
    PERM_CACHE_TTL: '0',
    WATCH_EDITS: 'false',
    ...overrides,
  };
}

/**
 * 构造一条群消息 update。
 * @param {Object} params 参数。
 * @returns {Record<string, any>} Telegram update。
 */
export function makeGroupUpdate({
  updateId = 1001,
  messageId = 11,
  chatId = GROUP_CHAT_ID,
  chatType = 'supergroup',
  from = TARGET_USER,
  text,
  caption,
  kind = 'message',
  senderChat,
  date,
} = {}) {
  const message = {
    message_id: messageId,
    chat: { id: chatId, type: chatType, title: 'DNS 病房' },
    date: date ?? sec('2026-12-13T02:00:00Z'),
  };
  if (from !== undefined) message.from = from;
  if (senderChat !== undefined) message.sender_chat = senderChat;
  if (text !== undefined) message.text = text;
  if (caption !== undefined) message.caption = caption;

  const update = { update_id: updateId, [kind]: message };
  return update;
}

/** 另一个群成员（用来点病历按钮，与患者区分开）。 */
export const VISITOR_USER = {
  id: 100000002,
  is_bot: false,
  first_name: 'Bob',
  last_name: 'Li',
  username: 'bob_li',
};

/**
 * 构造一条按钮回调 update（callback_query）。
 * @param {Object} [params] 参数。
 * @param {number} [params.updateId] update_id。
 * @param {string} [params.queryId] callback_query.id。
 * @param {string} [params.data] callback_data（形如 `mz:d:1`）。
 * @param {number} [params.messageId] 病历消息 id。
 * @param {number} [params.chatId] 群 id。
 * @param {Record<string, any>} [params.from] 点击者。
 * @returns {Record<string, any>} Telegram update。
 */
export function makeCallbackUpdate({
  updateId = 3001,
  queryId = 'cbq-1',
  data = '',
  messageId = 42,
  chatId = GROUP_CHAT_ID,
  from = VISITOR_USER,
} = {}) {
  return {
    update_id: updateId,
    callback_query: {
      id: queryId,
      from,
      message: {
        message_id: messageId,
        chat: { id: chatId, type: 'supergroup', title: 'DNS 病房' },
        date: sec('2026-12-13T02:00:00Z'),
      },
      chat_instance: '-1001234567890',
      data,
    },
  };
}
