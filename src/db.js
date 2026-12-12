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
