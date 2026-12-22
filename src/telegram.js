/**
 * @file Telegram Bot API 的薄封装。
 *
 * 三件事：
 * 1) call() 统一 POST + JSON + 超时 + 错误标准化；
 * 2) 429（rate limit）按 retry_after 重试一次，短等待才有意义；
 * 3) getMe 结果（bot id）进程内缓存 1 小时 —— 每个 update 都要用 botId 做
 *    “是不是我自己”的判断，不缓存会让 API 调用量翻倍。
 */

const API_BASE = 'https://api.telegram.org';
const REQUEST_TIMEOUT_MS = 10000;
const MAX_RETRY_AFTER_SECONDS = 3;
const BOT_ID_TTL_MS = 60 * 60 * 1000;

/** 禁言时逐项关闭 14 个权限字段，并配合 use_independent_chat_permissions。 */
const MUTED_PERMISSIONS = {
  can_send_messages: false, can_send_audios: false, can_send_documents: false,
  can_send_photos: false, can_send_videos: false, can_send_video_notes: false,
  can_send_voice_notes: false, can_send_polls: false, can_send_other_messages: false,
  can_add_web_page_previews: false, can_change_info: false, can_invite_users: false,
  can_pin_messages: false, can_manage_topics: false,
};

/**
 * 解禁用的权限表：与 MUTED_PERMISSIONS 一一对应的 14 项，全部显式 true。
 *
 * 为什么要写全：`use_independent_chat_permissions: true` 时**未列出的权限按 false 处理**，
 * 只传 can_send_messages 会让用户丢掉发语音/投票等能力；这也是 Telegram 文档里
 * “Pass True for all permissions to lift restrictions” 的做法（不传 until_date）。
 */
const UNMUTED_PERMISSIONS = {
  can_send_messages: true, can_send_audios: true, can_send_documents: true,
  can_send_photos: true, can_send_videos: true, can_send_video_notes: true,
  can_send_voice_notes: true, can_send_polls: true, can_send_other_messages: true,
  can_add_web_page_previews: true, can_change_info: true, can_invite_users: true,
  can_pin_messages: true, can_manage_topics: true,
};

/**
 * Bot API 返回 ok:false 时抛出的错误，保留 method / error_code / parameters。
 */
export class TelegramError extends Error {
  /**
   * @param {string} method API 方法名。
   * @param {string} description 错误描述。
   * @param {number} code Telegram error_code（网络层失败时为 HTTP 状态码）。
   * @param {{retry_after?: number, migrate_to_chat_id?: number} | null} parameters 原始 parameters。
   */
  constructor(method, description, code, parameters) {
    super(`${method} failed: ${description} (code=${code})`);
    this.name = 'TelegramError';
    this.method = method;
    this.description = description;
    this.code = code;
    this.parameters = parameters === null || parameters === undefined ? null : parameters;
  }
}

/**
 * 等待若干毫秒。
 * @param {number} ms 毫秒。
 * @returns {Promise<void>} 定时结束的 promise。
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 带超时的 fetch，避免网络挂死把 worker 拖到 CPU/墙钟上限。
 * @param {string} url 目标地址。
 * @param {RequestInit} init fetch 参数。
 * @returns {Promise<Response>} 响应。
 */
async function fetchWithTimeout(url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 调用 Bot API 并返回 result。
 * @param {string} token Bot Token。
 * @param {string} method API 方法名，例如 deleteMessage。
 * @param {Record<string, unknown>} [payload] 请求体。
 * @param {{retry?: boolean}} [options] retry=false 时禁用 429 重试。
 * @returns {Promise<any>} API 的 result 字段。
 * @throws {TelegramError} 当 ok 为 false 或网络异常时。
 */
export async function call(token, method, payload = {}, options = {}) {
  const allowRetry = options.retry !== false;
  const url = `${API_BASE}/bot${token}/${method}`;

  let response;
  try {
    response = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new TelegramError(method, `network error: ${reason}`, 0, null);
  }

  let data = null;
  try {
    data = await response.json();
  } catch (err) {
    data = null;
  }

  if (data !== null && data.ok === true) return data.result;

  const code = data !== null && Number.isFinite(Number(data.error_code)) ? Number(data.error_code) : response.status;
  const description = data !== null && typeof data.description === 'string' ? data.description : `HTTP ${response.status}`;
  const parameters = data !== null && data.parameters !== undefined ? data.parameters : null;

  // 429 只在等待很短时重试；retry_after 很大说明已严重超限，再等就是浪费 wall time。
  if (code === 429 && allowRetry) {
    const retryAfter = parameters !== null && parameters !== undefined ? Number(parameters.retry_after) : NaN;
    if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= MAX_RETRY_AFTER_SECONDS) {
      await sleep(retryAfter * 1000);
      return call(token, method, payload, { retry: false });
    }
  }

  throw new TelegramError(method, description, code, parameters);
}

/** @type {Map<string, {id: number, expiresAt: number}>} token -> botId 缓存。 */
const botIdCache = new Map();

/**
 * 取本 bot 的 user id（带 1 小时缓存）。
 * @param {string} token Bot Token。
 * @returns {Promise<number>} bot 的 user id。
 */
export async function getBotId(token) {
  if (token === '') throw new Error('missing BOT_TOKEN');
  const now = Date.now();
  const cached = botIdCache.get(token);
  if (cached !== undefined && cached.expiresAt > now) return cached.id;

  const me = await call(token, 'getMe', {});
  const id = me !== null && me !== undefined && Number.isFinite(Number(me.id)) ? Number(me.id) : 0;
  if (id === 0) throw new Error('getMe returned empty id');

  botIdCache.set(token, { id, expiresAt: now + BOT_ID_TTL_MS });
  return id;
}

/**
 * 删除消息，失败只告警不抛异常（“消息找不到/无权删除”都应继续走禁言）。
 * @param {string} token Bot Token。
 * @param {number} chatId 群 ID。
 * @param {number} messageId 消息 ID。
 * @returns {Promise<boolean>} true 表示删除成功。
 */
export async function tryDeleteMessage(token, chatId, messageId) {
  try {
    await call(token, 'deleteMessage', { chat_id: chatId, message_id: messageId });
    return true;
  } catch (err) {
    console.warn(`[telegram] deleteMessage failed (chat=${chatId}, msg=${messageId}): ${err.message}`);
    return false;
  }
}

/**
 * 以“独立权限”模式禁言到某个绝对时刻（14 项权限全 false + until_date）。
 *
 * until_date 由调用方算好（含本地日界截断与 now+60 抬升），这里只负责发送，
 * 避免时长策略散落在两层。
 * @param {string} token Bot Token。
 * @param {number} chatId 群 ID。
 * @param {number} userId 用户 ID。
 * @param {number} untilTs 解禁时刻的绝对 unix 秒。
 * @returns {Promise<boolean>} true 表示禁言成功。
 */
export async function tryRestrictMember(token, chatId, userId, untilTs) {
  const payload = {
    chat_id: chatId,
    user_id: userId,
    permissions: MUTED_PERMISSIONS,
    use_independent_chat_permissions: true,
    until_date: Math.floor(Number(untilTs)),
  };
  try {
    await call(token, 'restrictChatMember', payload);
    return true;
  } catch (err) {
    console.error(`[telegram] restrictChatMember failed (chat=${chatId}, user=${userId}): ${err.message}`);
    return false;
  }
}

/**
 * 立即解禁（“申请出院”把剩余时长减到 0 时用）。
 *
 * 与 tryRestrictMember 的区别：**不传 until_date**，并把 14 项权限全部显式打开。
 * 不传 until_date 是 Telegram 的“解除限制”语义；千万别传 0 或当前时刻附近的
 * until_date —— 那会被当成永久禁言。
 * @param {string} token Bot Token。
 * @param {number} chatId 群 ID。
 * @param {number} userId 用户 ID。
 * @returns {Promise<boolean>} true 表示解禁成功。
 */
export async function tryUnmuteMember(token, chatId, userId) {
  const payload = {
    chat_id: chatId,
    user_id: userId,
    permissions: UNMUTED_PERMISSIONS,
    use_independent_chat_permissions: true,
  };
  try {
    await call(token, 'restrictChatMember', payload);
    return true;
  } catch (err) {
    console.error(`[telegram] unmute(restrictChatMember) failed (chat=${chatId}, user=${userId}): ${err.message}`);
    return false;
  }
}

/**
 * 判断错误是否为 Telegram 的 `message is not modified`（HTTP 400）。
 *
 * 编辑病历消息时，若内容与键盘都没变化（例如同一用户被重复处理的边缘竞态），
 * Telegram 会返回 400 —— 这不是失败，应视为“已经是想要的样子”。
 * @param {unknown} err 捕获到的异常。
 * @returns {boolean} true 表示内容未变化。
 */
export function isMessageNotModifiedError(err) {
  if (!(err instanceof TelegramError)) return false;
  if (Number(err.code) !== 400) return false;
  return /message is not modified/i.test(String(err.description === null || err.description === undefined ? '' : err.description));
}

/**
 * 就地编辑消息文本（病历文案刷新 / 撤按钮）。
 *
 * 三种结果都只记日志不抛：`message is not modified` 视为成功；其它失败
 * （消息太旧、被删、无权编辑）记 warn 并返回 false —— 病历按钮刷新失败绝不能
 * 让 webhook 变成 500。
 * @param {string} token Bot Token。
 * @param {number | string} chatId 群 ID。
 * @param {number} messageId 消息 ID。
 * @param {string} text 新的 HTML 文本。
 * @param {Record<string, unknown>} replyMarkup reply_markup（清空键盘传 `{inline_keyboard: []}`）。
 * @returns {Promise<boolean>} true 表示消息已是目标状态（含“未变化”）。
 */
export async function tryEditMessage(token, chatId, messageId, text, replyMarkup) {
  try {
    await call(token, 'editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: replyMarkup,
    });
    return true;
  } catch (err) {
    if (isMessageNotModifiedError(err)) return true;
    console.warn(`[telegram] editMessageText failed (chat=${chatId}, msg=${messageId}): ${err.message}`);
    return false;
  }
}

/**
 * 回应按钮回调（不回应的话客户端会一直转圈）。
 *
 * 回应的文案只做提示，失败（query 过期、重复回应）只记日志，不影响业务流程。
 * @param {string} token Bot Token。
 * @param {string} callbackQueryId 回调 id。
 * @param {string} [text] 轻提示文案（最多 200 字符，过长 Telegram 会 400）。
 * @returns {Promise<boolean>} true 表示回应成功。
 */
export async function tryAnswerCallbackQuery(token, callbackQueryId, text = '') {
  const id = String(callbackQueryId === null || callbackQueryId === undefined ? '' : callbackQueryId);
  if (id === '') return false;
  const safeText = String(text).slice(0, 200);
  try {
    await call(token, 'answerCallbackQuery', { callback_query_id: id, text: safeText });
    return true;
  } catch (err) {
    console.warn(`[telegram] answerCallbackQuery failed (id=${id}): ${err.message}`);
    return false;
  }
}
