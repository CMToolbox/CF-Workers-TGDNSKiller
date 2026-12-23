/**
 * @file 测试替身：Telegram API stub、内存版 D1、控制台静音工具。
 *
 * 这些替身只模拟被测代码真正用到的能力（7 个 SQL + 5 个 Bot API 方法），
 * 这样测试能验证“真实调用顺序与 payload 形状”，而不是把自己的 mock 逻辑
 * 又测一遍。SQL 匹配用归一化后的前缀匹配，避免依赖缩进格式。
 */

/**
 * 归一化 SQL：压缩空白，便于前缀匹配。
 * @param {string} sql 原始 SQL。
 * @returns {string} 单行 SQL。
 */
function normalizeSql(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

/**
 * 创建内存版 D1（只实现本项目用到的语句）。
 * @param {{returningEmpty?: boolean}} [options] returningEmpty=true 时模拟 RETURNING 拿不到行。
 * @returns {any} 带 prepare() 的伪 D1Database，附带 __state 便于断言。
 */
export function createFakeDb(options = {}) {
  const returningEmpty = options.returningEmpty === true;
  /** @type {Map<string, any>} `${chat}|${user}|${day}` -> 行 */
  const violations = new Map();
  /** @type {Set<number>} 已处理的 update_id */
  const handled = new Set();
  /** @type {Map<number, any>} session_id -> 互动病历会话行 */
  const muteSessions = new Map();
  /** @type {Map<string, any>} `${session_id}|${user_id}` -> 参与记录行 */
  const muteActions = new Map();
  /** AUTOINCREMENT 模拟。 */
  let nextSessionId = 0;

  /**
   * @param {string} sql 归一化 SQL。
   * @param {unknown[]} args 绑定参数。
   * @returns {Promise<any>} first() 结果。
   */
  async function runFirst(sql, args) {
    if (sql.startsWith('INSERT INTO violations')) {
      const key = `${args[0]}|${args[1]}|${args[2]}`;
      const prev = violations.get(key);
      const next = prev === undefined ? 1 : prev.count + 1;
      violations.set(key, {
        chat_id: args[0],
        user_id: args[1],
        day: args[2],
        count: next,
        user_name: args[3],
        username: args[4],
        first_seen: prev === undefined ? args[5] : prev.first_seen,
        last_seen: args[6],
      });
      return returningEmpty ? null : { count: next };
    }
    if (sql.startsWith('SELECT count FROM violations')) {
      const row = violations.get(`${args[0]}|${args[1]}|${args[2]}`);
      return row === undefined ? null : { count: row.count };
    }
    if (sql.startsWith('SELECT COALESCE(SUM(count)')) {
      let total = 0;
      let users = 0;
      for (const row of violations.values()) {
        if (row.chat_id === args[0] && row.day === args[1]) {
          total += row.count;
          users += 1;
        }
      }
      return { total, users };
    }
    if (sql.startsWith('SELECT 1 AS ok')) return { ok: 1 };
    if (sql.includes('FROM mute_sessions WHERE session_id = ?')) {
      const row = muteSessions.get(Number(args[0]));
      return row === undefined ? null : { ...row };
    }
    throw new Error(`fake D1: unsupported first() SQL: ${sql}`);
  }

  /**
   * @param {string} sql 归一化 SQL。
   * @param {unknown[]} args 绑定参数。
   * @returns {Promise<any>} run() 结果。
   */
  async function runRun(sql, args) {
    if (sql.startsWith('INSERT OR IGNORE INTO handled_updates')) {
      const updateId = Number(args[0]);
      if (handled.has(updateId)) return { success: true, meta: { changes: 0 } };
      handled.add(updateId);
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith('DELETE FROM violations')) {
      let changes = 0;
      for (const [key, row] of violations) {
        const sameChatUser = row.chat_id === args[0] && row.user_id === args[1];
        const sameDay = args.length < 3 || row.day === args[2];
        if (sameChatUser && sameDay) {
          violations.delete(key);
          changes += 1;
        }
      }
      return { success: true, meta: { changes } };
    }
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
    throw new Error(`fake D1: unsupported run() SQL: ${sql}`);
  }

  /**
   * @param {string} sql 归一化 SQL。
   * @param {unknown[]} args 绑定参数。
   * @returns {Promise<any>} all() 结果。
   */
  async function runAll(sql, args) {
    if (sql.startsWith('SELECT user_id')) {
      const rows = [...violations.values()]
        .filter((row) => row.chat_id === args[0] && row.day === args[1])
        .sort((a, b) => b.count - a.count || b.last_seen - a.last_seen)
        .slice(0, Number(args[2]));
      return { results: rows, success: true };
    }
    if (sql.includes('FROM mute_sessions WHERE chat_id = ?')) {
      const rows = [...muteSessions.values()]
        .filter((row) => row.chat_id === Number(args[0]) && row.user_id === Number(args[1]) && row.status === 'active')
        .sort((a, b) => a.session_id - b.session_id);
      return { results: rows, success: true };
    }
    if (sql.includes('FROM mute_actions WHERE session_id = ?')) {
      const rows = [...muteActions.values()]
        .filter((row) => row.session_id === Number(args[0]))
        .sort((a, b) => a.created_at - b.created_at);
      return { results: rows, success: true };
    }
    throw new Error(`fake D1: unsupported all() SQL: ${sql}`);
  }

  /**
   * 构造一个 statement（bind 后可链式调用）。
   * @param {string} sql 归一化 SQL。
   * @param {unknown[]} args 已绑定参数。
   * @returns {any} statement。
   */
  function statement(sql, args = []) {
    return {
      bind: (...next) => statement(sql, next),
      first: () => runFirst(sql, args),
      run: () => runRun(sql, args),
      all: () => runAll(sql, args),
    };
  }

  return {
    prepare: (sql) => statement(normalizeSql(sql)),
    __violations: violations,
    __handled: handled,
    __muteSessions: muteSessions,
    __muteActions: muteActions,
  };
}

/**
 * 创建 Bot API stub，并接管 globalThis.fetch。
 * @param {Object} [options] 行为开关。
 * @param {Record<string, any>} [options.botMember] getChatMember 对 bot 自身的返回。
 * @param {Record<string, any>} [options.targetMember] getChatMember 对其他用户的返回。
 * @param {boolean} [options.failRestrict] 首次及后续 restrictChatMember 是否失败。
 * @param {boolean} [options.failDelete] deleteMessage 是否失败。
 * @param {number} [options.retryAfterOnce] 首次调用返回 429 的 retry_after 秒数。
 * @returns {any} stub 控制器（.calls / .state / .restore()）。
 */
export function createTelegramStub(options = {}) {
  /** @type {Array<{method: string, payload: Record<string, any>}>} */
  const calls = [];
  const state = {
    botMember: options.botMember ?? { status: 'creator' },
    targetMember: options.targetMember ?? { status: 'member' },
    failRestrict: options.failRestrict === true,
    failDelete: options.failDelete === true,
    retryAfterOnce: Number.isFinite(options.retryAfterOnce) ? options.retryAfterOnce : 0,
    botId: 777000,
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const method = String(url).split('/').pop();
    const payload = init !== undefined && typeof init.body === 'string' ? JSON.parse(init.body) : {};
    calls.push({ method, payload });

    const ok = (result) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    const fail = (code, description, parameters) =>
      new Response(JSON.stringify({ ok: false, error_code: code, description, parameters }), { status: 400 });

    if (state.retryAfterOnce > 0) {
      state.retryAfterOnce = 0;
      return fail(429, 'Too Many Requests: retry later', { retry_after: 1 });
    }
    if (method === 'getMe') return ok({ id: state.botId, is_bot: true, first_name: 'Killer' });
    if (method === 'getChatMember') {
      return ok(Number(payload.user_id) === state.botId ? state.botMember : state.targetMember);
    }
    if (method === 'deleteMessage') return state.failDelete ? fail(400, "Bad Request: message can't be deleted") : ok(true);
    if (method === 'restrictChatMember') {
      return state.failRestrict ? fail(400, 'Bad Request: not enough rights to restrict/unrestrict chat member') : ok(true);
    }
    if (method === 'sendMessage') return ok({ message_id: 1 });
    if (method === 'answerCallbackQuery') return ok(true);
    if (method === 'editMessageText') return ok({ message_id: Number(payload.message_id) });
    if (method === 'getWebhookInfo') return ok({ url: 'https://example.com/' });
    if (method === 'setWebhook' || method === 'deleteWebhook') return ok(true);
    return fail(404, `Not Found: method ${method}`);
  };

  return {
    calls,
    state,
    /**
     * 取指定方法的调用记录。
     * @param {string} method 方法名。
     * @returns {Array<Record<string, any>>} payload 列表。
     */
    payloads: (method) => calls.filter((c) => c.method === method).map((c) => c.payload),
    /** 恢复原始 fetch。 */
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

/**
 * 临时静音 console.warn/error/log，避免预期内的告警淹没测试输出。
 * @returns {() => void} 恢复函数。
 */
export function silenceConsole() {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  return () => {
    console.log = saved.log;
    console.warn = saved.warn;
    console.error = saved.error;
  };
}
