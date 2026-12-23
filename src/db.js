/**
 * @file D1 数据访问层。
 *
 * 只要 SQL 与 bind 顺序在这里对齐，上层就不需要关心 D1 细节。
 * 计数的原子性完全交给 `INSERT ... ON CONFLICT DO UPDATE ... RETURNING count`
 * ——并发下不会出现“读-改-写”丢计数。
 */

/** 原子自增当日违规计数并返回最新值。bind 顺序：chat,user,day,name,username,first,last。 */
const UPSERT_VIOLATION_SQL = `
INSERT INTO violations (chat_id, user_id, day, count, user_name, username, first_seen, last_seen)
VALUES (?, ?, ?, 1, ?, ?, ?, ?)
ON CONFLICT(chat_id, user_id, day) DO UPDATE SET
  count = count + 1,
  user_name = excluded.user_name,
  username = excluded.username,
  last_seen = excluded.last_seen
RETURNING count
`;

/** RETURNING 在个别兼容层可能拿不到行时的回退查询。 */
const SELECT_COUNT_SQL = 'SELECT count FROM violations WHERE chat_id = ? AND user_id = ? AND day = ?';

/** 幂等去重：update_id 是主键，重复投递插入无效果。 */
const INSERT_HANDLED_SQL =
  'INSERT OR IGNORE INTO handled_updates (update_id, chat_id, message_id, user_id, created_at) VALUES (?, ?, ?, ?, ?)';

/** 当日排行榜。bind 顺序：chat_id, day, limit。 */
const SELECT_DAILY_STATS_SQL = `
SELECT user_id, user_name, username, count, first_seen, last_seen
FROM violations
WHERE chat_id = ? AND day = ?
ORDER BY count DESC, last_seen DESC
LIMIT ?
`;

/** 当日合计。 */
const SELECT_DAILY_TOTAL_SQL =
  'SELECT COALESCE(SUM(count), 0) AS total, COUNT(*) AS users FROM violations WHERE chat_id = ? AND day = ?';

/** 清空某用户在某群的全部记录。 */
const DELETE_USER_ALL_SQL = 'DELETE FROM violations WHERE chat_id = ? AND user_id = ?';

/** 清空某用户在指定日期的记录。 */
const DELETE_USER_DAY_SQL = 'DELETE FROM violations WHERE chat_id = ? AND user_id = ? AND day = ?';

// ------------------------------------------------ 互动病历（0002_mute_interaction.sql）

/** 会话列投影：所有 SELECT 共用，避免列顺序在读写两端漂移。 */
const SESSION_COLUMNS =
  'session_id, chat_id, user_id, notice_chat_id, notice_message_id, base_text, until_ts, status, created_at, closed_at';

/** 参与记录列投影。 */
const ACTION_COLUMNS = 'session_id, user_id, action, user_name, username, until_ts_after, created_at';

/**
 * 建一条 active 病历会话。notice_message_id 先留 0，等 sendMessage 成功回填。
 * bind 顺序：chat_id, user_id, notice_chat_id, base_text, until_ts, created_at。
 */
const INSERT_SESSION_SQL = `
INSERT INTO mute_sessions (chat_id, user_id, notice_chat_id, notice_message_id, base_text, until_ts, status, created_at, closed_at)
VALUES (?, ?, ?, 0, ?, ?, 'active', ?, 0)
`;

/** 回填病历消息 id。 */
const ATTACH_NOTICE_SQL = 'UPDATE mute_sessions SET notice_message_id = ? WHERE session_id = ?';

/** 按 session_id 读单条会话。 */
const SELECT_SESSION_SQL = `SELECT ${SESSION_COLUMNS} FROM mute_sessions WHERE session_id = ?`;

/** 读某群某患者所有仍在住院的会话（新病历产生时逐个关闭）。 */
const SELECT_ACTIVE_SESSIONS_SQL = `SELECT ${SESSION_COLUMNS} FROM mute_sessions WHERE chat_id = ? AND user_id = ? AND status = 'active' ORDER BY session_id ASC`;

/** 条件更新 until_ts（CAS）：只有 until_ts 没被别人改过才生效，防止并发丢更新/重复计费。 */
const CAS_SESSION_UNTIL_SQL =
  "UPDATE mute_sessions SET until_ts = ? WHERE session_id = ? AND status = 'active' AND until_ts = ?";

/** 标记出院：状态转 discharged 并记下 closed_at。 */
const DISCHARGE_SESSION_SQL =
  "UPDATE mute_sessions SET until_ts = ?, status = 'discharged', closed_at = ? WHERE session_id = ? AND status = 'active'";

/** 关闭会话（新病历顶掉旧病历 / 病历消息没发出去时的兜底），只对 active 生效。 */
const CLOSE_SESSION_SQL = "UPDATE mute_sessions SET status = ?, closed_at = ? WHERE session_id = ? AND status = 'active'";

/**
 * 记录一次参与。主键 (session_id, user_id) + INSERT OR IGNORE：
 * 重复/互斥点击拿不到行（changes=0），天然幂等且不怕并发。
 * bind 顺序：session_id, user_id, action, user_name, username, until_ts_after, created_at。
 */
const INSERT_ACTION_SQL = `
INSERT OR IGNORE INTO mute_actions (session_id, user_id, action, user_name, username, until_ts_after, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
`;

/** 读某张病历的全部参与记录，按点击时间（含插入顺序）排序，用于渲染名单。 */
const SELECT_SESSION_ACTIONS_SQL = `SELECT ${ACTION_COLUMNS} FROM mute_actions WHERE session_id = ? ORDER BY created_at ASC, rowid ASC`;

/** 回滚参与记录（Telegram 侧 restrict 失败时用，保证“没有生效就不记账”）。 */
const DELETE_ACTION_SQL = 'DELETE FROM mute_actions WHERE session_id = ? AND user_id = ? AND action = ?';

/**
 * 回填参与记录的 until_ts_after 快照。
 * 步长取决于“本次用户的参与序号”（插入之后才读得出来），所以插入时只能先占位，
 * 等动作真实落地后再回填；bind 顺序：until_ts_after, session_id, user_id, action。
 */
const UPDATE_ACTION_UNTIL_SQL =
  'UPDATE mute_actions SET until_ts_after = ? WHERE session_id = ? AND user_id = ? AND action = ?';

/**
 * 把 D1 的整数列安全转成 number。
 * @param {unknown} value 原始值。
 * @param {number} fallback 兜底值。
 * @returns {number} 数字。
 */
function toInt(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : fallback;
}

/**
 * 当日违规计数 +1，返回最新次数。
 * @param {D1Database} db D1 绑定。
 * @param {Object} params 参数。
 * @param {number} params.chatId 群 ID。
 * @param {number} params.userId 用户 ID。
 * @param {string} params.day 本地日期 YYYY-MM-DD。
 * @param {string} params.userName 显示名快照。
 * @param {string} params.username @username 快照（可空串）。
 * @param {number} params.now unix 秒。
 * @returns {Promise<number>} 本次是当日第几次（>=1）。
 */
export async function bumpViolation(db, { chatId, userId, day, userName, username, now }) {
  const row = await db
    .prepare(UPSERT_VIOLATION_SQL)
    .bind(chatId, userId, day, userName, username, now, now)
    .first();

  const returned = row === null || row === undefined ? NaN : Number(row.count);
  if (Number.isFinite(returned) && returned > 0) return Math.trunc(returned);

  // 少数 D1 兼容层对 RETURNING 支持不完整，这里多花一次查询换正确性。
  const fallback = await db.prepare(SELECT_COUNT_SQL).bind(chatId, userId, day).first();
  const fallbackCount = fallback === null || fallback === undefined ? NaN : Number(fallback.count);
  if (Number.isFinite(fallbackCount) && fallbackCount > 0) return Math.trunc(fallbackCount);
  return 1;
}

/**
 * 抢占一个 update_id 的处理权（幂等去重）。
 * @param {D1Database} db D1 绑定。
 * @param {Object} params 参数。
 * @param {number} params.updateId Telegram update_id。
 * @param {number} params.chatId 群 ID。
 * @param {number} params.messageId 消息 ID。
 * @param {number} params.userId 用户 ID。
 * @param {number} params.now unix 秒。
 * @returns {Promise<boolean>} true 表示首次处理，false 表示重复投递。
 */
export async function claimUpdate(db, { updateId, chatId, messageId, userId, now }) {
  const result = await db.prepare(INSERT_HANDLED_SQL).bind(updateId, chatId, messageId, userId, now).run();
  const changes = result !== null && result !== undefined && result.meta !== undefined ? toInt(result.meta.changes, 0) : 0;
  return changes > 0;
}

/**
 * 查询某群某日的违规排行。
 * @param {D1Database} db D1 绑定。
 * @param {number} chatId 群 ID。
 * @param {string} day 本地日期 YYYY-MM-DD。
 * @param {number} [limit] 返回条数上限，默认 20。
 * @returns {Promise<Array<Record<string, unknown>>>} 排行数组。
 */
export async function getDailyStats(db, chatId, day, limit = 20) {
  const safeLimit = Math.min(Math.max(toInt(limit, 20), 1), 100);
  const result = await db.prepare(SELECT_DAILY_STATS_SQL).bind(chatId, day, safeLimit).all();
  const rows = result !== null && result !== undefined && Array.isArray(result.results) ? result.results : [];
  return rows.map((row) => ({
    user_id: toInt(row.user_id, 0),
    user_name: row.user_name === null || row.user_name === undefined ? '' : String(row.user_name),
    username: row.username === null || row.username === undefined ? '' : String(row.username),
    count: toInt(row.count, 0),
    first_seen: toInt(row.first_seen, 0),
    last_seen: toInt(row.last_seen, 0),
  }));
}

/**
 * 查询某群某日的合计数据。
 * @param {D1Database} db D1 绑定。
 * @param {number} chatId 群 ID。
 * @param {string} day 本地日期 YYYY-MM-DD。
 * @returns {Promise<{total: number, users: number}>} 合计次数与人数。
 */
export async function getDaySummary(db, chatId, day) {
  const row = await db.prepare(SELECT_DAILY_TOTAL_SQL).bind(chatId, day).first();
  return {
    total: row === null || row === undefined ? 0 : toInt(row.total, 0),
    users: row === null || row === undefined ? 0 : toInt(row.users, 0),
  };
}

/**
 * 删除某用户在群内的违规记录（不传 day 则删除全部日期）。
 * @param {D1Database} db D1 绑定。
 * @param {number} chatId 群 ID。
 * @param {number} userId 用户 ID。
 * @param {string} [day] 可选，指定日期 YYYY-MM-DD。
 * @returns {Promise<number>} 被删除的行数。
 */
export async function resetUser(db, chatId, userId, day) {
  const hasDay = typeof day === 'string' && day !== '';
  const statement = hasDay
    ? db.prepare(DELETE_USER_DAY_SQL).bind(chatId, userId, day)
    : db.prepare(DELETE_USER_ALL_SQL).bind(chatId, userId);
  const result = await statement.run();
  return result !== null && result !== undefined && result.meta !== undefined ? toInt(result.meta.changes, 0) : 0;
}

/**
 * 轻量探活：SELECT 1，用于状态页展示 D1 是否可用。
 * @param {D1Database} db D1 绑定。
 * @returns {Promise<boolean>} true 表示 D1 可读。
 */
export async function pingDatabase(db) {
  if (db === null || db === undefined) return false;
  try {
    const row = await db.prepare('SELECT 1 AS ok').first();
    return row !== null && row !== undefined && toInt(row.ok, 0) === 1;
  } catch (err) {
    console.error('[db] ping failed', err instanceof Error ? err.message : err);
    return false;
  }
}

// ------------------------------------------------ 互动病历 DAO

/**
 * 把 D1 的 TEXT 列安全转成 string。
 * @param {unknown} value 原始值。
 * @returns {string} 字符串（null/undefined 转空串）。
 */
function toText(value) {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * 会话行 -> 驼峰对象。
 * @param {Record<string, unknown> | null | undefined} row D1 返回行。
 * @returns {any | null} 归一化会话对象；空行返回 null。
 */
function mapSessionRow(row) {
  if (row === null || row === undefined) return null;
  return {
    session_id: toInt(row.session_id, 0),
    chat_id: toInt(row.chat_id, 0),
    user_id: toInt(row.user_id, 0),
    notice_chat_id: toInt(row.notice_chat_id, 0),
    notice_message_id: toInt(row.notice_message_id, 0),
    base_text: toText(row.base_text),
    until_ts: toInt(row.until_ts, 0),
    status: toText(row.status) === '' ? 'active' : toText(row.status),
    created_at: toInt(row.created_at, 0),
    closed_at: toInt(row.closed_at, 0),
  };
}

/**
 * 参与记录行 -> 归一化对象。
 * @param {Record<string, unknown>} row D1 返回行。
 * @returns {any} 归一化参与记录。
 */
function mapActionRow(row) {
  return {
    session_id: toInt(row.session_id, 0),
    user_id: toInt(row.user_id, 0),
    action: toText(row.action),
    user_name: toText(row.user_name),
    username: toText(row.username),
    until_ts_after: toInt(row.until_ts_after, 0),
    created_at: toInt(row.created_at, 0),
  };
}

/**
 * 从 run() 结果里取受影响行数。
 * @param {any} result D1 run() 返回值。
 * @returns {number} 受影响行数（拿不到按 0）。
 */
function changesOf(result) {
  return result !== null && result !== undefined && result.meta !== undefined ? toInt(result.meta.changes, 0) : 0;
}

/**
 * 新建一条 active 病历会话。
 * @param {D1Database} db D1 绑定。
 * @param {Object} params 参数。
 * @param {number} params.chatId 群 ID。
 * @param {number} params.userId 患者 user id。
 * @param {string} params.baseText 病历原始 HTML 文本。
 * @param {number} params.untilTs 当前解禁时刻（unix 秒）。
 * @param {number} params.now 当前 unix 秒。
 * @returns {Promise<number>} 新建的 session_id；拿不到（无自增 id）返回 0。
 */
export async function createMuteSession(db, { chatId, userId, baseText, untilTs, now }) {
  const result = await db
    .prepare(INSERT_SESSION_SQL)
    .bind(chatId, userId, chatId, String(baseText), untilTs, now)
    .run();
  const lastRowId = result !== null && result !== undefined && result.meta !== undefined ? toInt(result.meta.last_row_id, 0) : 0;
  return lastRowId > 0 ? lastRowId : 0;
}

/**
 * 回填病历消息 id（sendMessage 成功后调用）。
 * @param {D1Database} db D1 绑定。
 * @param {number} sessionId 会话 id。
 * @param {number} messageId 病历消息 id。
 * @returns {Promise<boolean>} true 表示已回填。
 */
export async function attachNoticeMessage(db, sessionId, messageId) {
  const result = await db.prepare(ATTACH_NOTICE_SQL).bind(messageId, sessionId).run();
  return changesOf(result) > 0;
}

/**
 * 按 session_id 读会话。
 * @param {D1Database} db D1 绑定。
 * @param {number} sessionId 会话 id。
 * @returns {Promise<any | null>} 会话对象或 null。
 */
export async function getMuteSession(db, sessionId) {
  const row = await db.prepare(SELECT_SESSION_SQL).bind(sessionId).first();
  return mapSessionRow(row);
}

/**
 * 读某群某患者所有 active 会话（新病历产生时要把它们全部关闭）。
 * @param {D1Database} db D1 绑定。
 * @param {number} chatId 群 ID。
 * @param {number} userId 患者 user id。
 * @returns {Promise<any[]>} 会话数组（按 session_id 升序）。
 */
export async function listActiveMuteSessions(db, chatId, userId) {
  const result = await db.prepare(SELECT_ACTIVE_SESSIONS_SQL).bind(chatId, userId).all();
  const rows = result !== null && result !== undefined && Array.isArray(result.results) ? result.results : [];
  return rows.map((row) => mapSessionRow(row)).filter((session) => session !== null);
}

/**
 * 条件更新 until_ts（CAS）：只有库里还是 expectedUntilTs 才写入。
 * @param {D1Database} db D1 绑定。
 * @param {Object} params 参数。
 * @param {number} params.sessionId 会话 id。
 * @param {number} params.expectedUntilTs 期望的旧解禁时刻。
 * @param {number} params.newUntilTs 新的解禁时刻。
 * @returns {Promise<boolean>} true 表示本次写入生效（false = 被别人先改了，调用方需重读重试）。
 */
export async function compareAndSetSessionUntil(db, { sessionId, expectedUntilTs, newUntilTs }) {
  const result = await db.prepare(CAS_SESSION_UNTIL_SQL).bind(newUntilTs, sessionId, expectedUntilTs).run();
  return changesOf(result) > 0;
}

/**
 * 标记会话出院（status=discharged）。
 * @param {D1Database} db D1 绑定。
 * @param {Object} params 参数。
 * @param {number} params.sessionId 会话 id。
 * @param {number} params.untilTs 出院时的解禁时刻快照。
 * @param {number} params.now 当前 unix 秒。
 * @returns {Promise<boolean>} true 表示本次状态迁移生效。
 */
export async function markSessionDischarged(db, { sessionId, untilTs, now }) {
  const result = await db.prepare(DISCHARGE_SESSION_SQL).bind(untilTs, now, sessionId).run();
  return changesOf(result) > 0;
}

/**
 * 关闭会话（status 通常传 'closed'），只对 active 生效。
 * @param {D1Database} db D1 绑定。
 * @param {Object} params 参数。
 * @param {number} params.sessionId 会话 id。
 * @param {string} [params.status] 目标状态，缺省 'closed'。
 * @param {number} params.now 当前 unix 秒。
 * @returns {Promise<boolean>} true 表示本次状态迁移生效。
 */
export async function closeMuteSession(db, { sessionId, status = 'closed', now }) {
  const result = await db.prepare(CLOSE_SESSION_SQL).bind(status, now, sessionId).run();
  return changesOf(result) > 0;
}

/**
 * 记录一次参与（加大药量 / 申请出院）。
 * @param {D1Database} db D1 绑定。
 * @param {Object} params 参数。
 * @param {number} params.sessionId 会话 id。
 * @param {number} params.userId 参与人 user id。
 * @param {string} params.action 'dose' | 'discharge'。
 * @param {string} params.userName 显示名快照。
 * @param {string} params.username @username 快照（可空串）。
 * @param {number} params.untilTsAfter 本次动作后的 until_ts 快照（插入时通常是占位 0，
 *   真实值由 setSessionActionUntil 回填；0 也可表示“立即解禁”）。
 * @param {number} params.now 当前 unix 秒。
 * @returns {Promise<boolean>} true 表示首次参与；false 表示该用户已参与过本张病历（重复或互斥点击）。
 */
export async function addSessionAction(db, { sessionId, userId, action, userName, username, untilTsAfter, now }) {
  const result = await db
    .prepare(INSERT_ACTION_SQL)
    .bind(sessionId, userId, action, String(userName), String(username), untilTsAfter, now)
    .run();
  return changesOf(result) > 0;
}

/**
 * 回填参与记录的 until_ts_after 快照（动作真实落地后调用）。
 * @param {D1Database} db D1 绑定。
 * @param {Object} params 参数。
 * @param {number} params.sessionId 会话 id。
 * @param {number} params.userId 参与人 user id。
 * @param {string} params.action 动作（必须与记录里的 action 一致才更新）。
 * @param {number} params.untilTsAfter 本次动作后的 until_ts 快照（0 = 立即解禁）。
 * @returns {Promise<boolean>} true 表示已回填。
 */
export async function setSessionActionUntil(db, { sessionId, userId, action, untilTsAfter }) {
  const result = await db
    .prepare(UPDATE_ACTION_UNTIL_SQL)
    .bind(untilTsAfter, sessionId, userId, action)
    .run();
  return changesOf(result) > 0;
}

/**
 * 读某张病历的全部参与记录（按点击时间升序）。
 * @param {D1Database} db D1 绑定。
 * @param {number} sessionId 会话 id。
 * @returns {Promise<any[]>} 参与记录数组。
 */
export async function listSessionActions(db, sessionId) {
  const result = await db.prepare(SELECT_SESSION_ACTIONS_SQL).bind(sessionId).all();
  const rows = result !== null && result !== undefined && Array.isArray(result.results) ? result.results : [];
  return rows.map((row) => mapActionRow(row));
}

/**
 * 删除一条参与记录（Telegram 侧动作失败时回滚，保证“没生效就不记账”）。
 * @param {D1Database} db D1 绑定。
 * @param {Object} params 参数。
 * @param {number} params.sessionId 会话 id。
 * @param {number} params.userId 参与人 user id。
 * @param {string} params.action 'dose' | 'discharge'。
 * @returns {Promise<number>} 被删除的行数。
 */
export async function removeSessionAction(db, { sessionId, userId, action }) {
  const result = await db.prepare(DELETE_ACTION_SQL).bind(sessionId, userId, action).run();
  return changesOf(result);
}
