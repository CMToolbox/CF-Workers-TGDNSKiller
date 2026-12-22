/**
 * @file 核心编排：权限校验 → 关键字匹配 → 去重 → 计数 → 删消息 → 禁言 → 提醒（互动病历）。
 *
 * 取舍：任何单步失败都不向上抛（webhook 必须回 200，否则 Telegram 会一直重投）；
 * 便宜的过滤（chat.type / from / 文本 / 正则）全放最前面，保证不命中的普通消息
 * 零 API 调用、零 D1 写入；权限检查结果按 chat 缓存，否则每条消息多一次 getChatMember。
 *
 * `callback_query`（病历按钮点击）在入口最早分流到 interaction.js，不参与上面的任何过滤。
 */

import { attachNoticeMessage, bumpViolation, claimUpdate, closeMuteSession, createMuteSession } from './db.js';
import { displayName, renderNotice } from './format.js';
import { buildNoticeKeyboard, closeStaleSessions, handleCallbackQuery } from './interaction.js';
import { call, getBotId, tryDeleteMessage, tryRestrictMember } from './telegram.js';
import { coursesFromMinutes, dayEndSeconds, dayKey, getTierMinutes, unixSeconds } from './time.js';

/** 只有群组类会话才做管理动作。 */
const GROUP_CHAT_TYPES = new Set(['group', 'supergroup']);

/** 权限缓存上限，防止超多群场景下 Map 无限膨胀。 */
const PERM_CACHE_MAX_ENTRIES = 500;

/** @type {Map<number, {ok: boolean, expiresAt: number}>} chat_id -> 权限检查结果。 */
const permissionCache = new Map();

/**
 * 判断 getChatMember 的返回值是否具备「删消息 + 禁言」两项权限。
 * @param {Record<string, any> | null | undefined} member ChatMember 对象。
 * @returns {boolean} true 表示可以执行管理动作。
 */
export function hasModerationRights(member) {
  if (member === null || member === undefined) return false;
  if (member.status === 'creator') return true;
  return member.status === 'administrator' && member.can_delete_messages === true && member.can_restrict_members === true;
}

/** 让某个群的权限缓存立即失效（权限变更、或禁言失败时调用）。 */
export function invalidatePermissionCache(chatId) {
  permissionCache.delete(chatId);
}

/** 把异常压成一行可读文本（Worker 日志里 Error 对象不好看）。 */
function describeError(err) {
  return err instanceof Error ? err.message : String(err);
}

/** 检查 bot 在群内是否有管理权限（带 per-chat 缓存）。 */
async function ensureRights(cfg, chatId) {
  const now = Date.now();
  const cached = permissionCache.get(chatId);
  if (cached !== undefined && cached.expiresAt > now) return cached.ok;

  const botId = await getBotId(cfg.botToken);
  let granted = false;
  try {
    granted = hasModerationRights(await call(cfg.botToken, 'getChatMember', { chat_id: chatId, user_id: botId }));
  } catch (err) {
    // 拿不到权限信息（被踢、chat 不存在、网络抖动）一律按“无权限”静默处理。
    console.warn(`[moderation] getChatMember(bot) failed in chat ${chatId}: ${describeError(err)}`);
  }

  if (cfg.permCacheTtlMs > 0) {
    if (permissionCache.size >= PERM_CACHE_MAX_ENTRIES) permissionCache.clear();
    permissionCache.set(chatId, { ok: granted, expiresAt: now + cfg.permCacheTtlMs });
  }
  return granted;
}

/** 选出待处理消息：是否看 edited_message 由 WATCH_EDITS 决定。 */
function selectMessage(update, cfg) {
  if (update.message !== undefined && update.message !== null) return update.message;
  if (cfg.watchEdits && update.edited_message !== undefined && update.edited_message !== null) return update.edited_message;
  return null;
}

/** 取正文：文本消息看 text，媒体消息看 caption。 */
function extractText(message) {
  if (typeof message.text === 'string' && message.text !== '') return message.text;
  if (typeof message.caption === 'string' && message.caption !== '') return message.caption;
  return '';
}

/** 同步预过滤：不满足条件直接丢弃，避免任何 API / D1 调用。 */
function isCandidateMessage(message) {
  const chat = message.chat;
  if (chat === null || chat === undefined || !GROUP_CHAT_TYPES.has(chat.type)) return false;
  const from = message.from;
  if (from === null || from === undefined || from.is_bot === true) return false;
  // 匿名管理员 / 频道代发没有真实 from，越权处理容易误伤，直接跳过。
  return message.sender_chat === undefined || message.sender_chat === null ? extractText(message) !== '' : false;
}

/**
 * 目标是否管理员/群主。语义是**只跳过禁言，不跳过删除与提醒**：Telegram 不允许
 * 禁言管理员，硬发 restrictChatMember 只会拿到 "user is an administrator" 400。
 */
async function isPrivilegedTarget(cfg, chatId, userId) {
  try {
    const member = await call(cfg.botToken, 'getChatMember', { chat_id: chatId, user_id: userId });
    return member !== null && member !== undefined && (member.status === 'creator' || member.status === 'administrator');
  } catch (err) {
    // 查不到就按“普通成员”处理：宁可尝试禁言（失败也不谎报），也不算漏掉删除与提醒。
    console.warn(`[moderation] getChatMember(target) failed: ${describeError(err)}`);
    return false;
  }
}

/**
 * 解禁时刻 = min(now + 理论时长, 本地当日 23:59:59)，且不低于 now + 60：不跨日是为了避免
 * “禁言还在、次日计数已清零”；抬到 now+60 是因为 Telegram 把距当前 <30 秒的 until_date
 * 当成**永久禁言** —— 宁可略微越过午夜，也不能把用户永久封掉。
 * @param {number} now 当前 unix 秒。
 * @param {number} tierMinutes 本档理论禁言分钟数。
 * @param {Date} nowDate 当前时刻（用于算时区日界）。
 * @param {string} tzName IANA 时区名。
 * @returns {number} 绝对 unix 秒。
 */
function resolveUntilTs(now, tierMinutes, nowDate, tzName) {
  const hardEnd = dayEndSeconds(nowDate, tzName);
  const untilTs = Math.min(now + tierMinutes * 60, hardEnd);
  return untilTs < now + 60 ? now + 60 : untilTs;
}

/**
 * 发送患者提醒；失败只记日志。原消息已删除，绝不带 reply 参数。
 * @param {Object} params 参数。
 * @param {any} params.cfg 归一化配置。
 * @param {number} params.chatId 群 ID。
 * @param {string} params.text 已渲染好的 HTML 文本。
 * @param {Record<string, unknown>} [params.replyMarkup] inline keyboard（仅互动病历才传）。
 * @returns {Promise<{ok: boolean, messageId: number}>} 发送结果（含病历消息 id，用于回填会话）。
 */
async function trySendNotice({ cfg, chatId, text, replyMarkup }) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  };
  if (replyMarkup !== undefined) payload.reply_markup = replyMarkup;
  try {
    const result = await call(cfg.botToken, 'sendMessage', payload);
    const messageId = Number(result === null || result === undefined ? NaN : result.message_id);
    return { ok: true, messageId: Number.isFinite(messageId) && messageId > 0 ? Math.trunc(messageId) : 0 };
  } catch (err) {
    console.error(`[moderation] sendMessage(notice) failed (chat=${chatId}): ${describeError(err)}`);
    return { ok: false, messageId: 0 };
  }
}

/**
 * 建互动病历会话并返回 session_id。
 *
 * 必须先建会话（拿到 session_id）再发消息：按钮里的 callback_data 要带 session_id。
 * 失败只记日志返回 0 —— 病历照发，只是不挂按钮（互动病历是增强，不是主流程的硬依赖）。
 * @param {Object} params 参数。
 * @param {any} params.db D1 绑定。
 * @param {number} params.chatId 群 ID。
 * @param {number} params.userId 患者 user id。
 * @param {string} params.baseText 病历原始 HTML 文本。
 * @param {number} params.untilTs 本次禁言的解禁时刻。
 * @param {number} params.now 当前 unix 秒。
 * @returns {Promise<number>} session_id，失败为 0。
 */
async function openSession({ db, chatId, userId, baseText, untilTs, now }) {
  try {
    const sessionId = await createMuteSession(db, { chatId, userId, baseText, untilTs, now });
    if (sessionId <= 0) console.warn(`[moderation] createMuteSession returned no id (chat=${chatId}, user=${userId})`);
    return sessionId;
  } catch (err) {
    console.error(`[moderation] createMuteSession failed (chat=${chatId}, user=${userId}): ${describeError(err)}`);
    return 0;
  }
}

/**
 * 病历消息发出后的收尾：成功则回填 notice_message_id；失败则把会话关掉。
 *
 * 留着 active 但没消息的会话，会让之后的点击全部落到一条不存在的消息上，
 * 还会白白占着“新病历关闭旧病历”的名单，所以宁可立刻关掉。
 * @param {Object} params 参数。
 * @param {any} params.db D1 绑定。
 * @param {number} params.sessionId 会话 id。
 * @param {number} params.messageId 病历消息 id（0 表示没发出去）。
 * @param {number} params.now 当前 unix 秒。
 * @returns {Promise<void>} 无返回值。
 */
async function finalizeSession({ db, sessionId, messageId, now }) {
  try {
    if (messageId > 0) {
      await attachNoticeMessage(db, sessionId, messageId);
      return;
    }
    await closeMuteSession(db, { sessionId, status: 'closed', now });
  } catch (err) {
    console.error(`[moderation] finalizeSession failed (session=${sessionId}): ${describeError(err)}`);
  }
}

/** 处理 my_chat_member：bot 自身成员状态变化时让权限缓存立即失效。 */
async function handleChatMemberEvent(update, cfg) {
  const event = update.my_chat_member !== undefined && update.my_chat_member !== null ? update.my_chat_member : update.chat_member;
  if (event === null || event === undefined || event.chat === undefined || event.chat === null) return;
  const chatId = Number(event.chat.id);
  if (!Number.isFinite(chatId)) return;

  const member = event.new_chat_member;
  const memberId = Number(member?.user?.id);

  let botId = 0;
  try {
    botId = await getBotId(cfg.botToken);
  } catch (err) {
    // 拿不到 botId 无法判定，保守起见直接失效缓存。
    console.warn(`[moderation] getBotId failed: ${describeError(err)}`);
  }
  if (!Number.isFinite(memberId) || botId === 0 || memberId === botId) invalidatePermissionCache(chatId);
}

/**
 * 处理一条 Telegram update 的主入口；内部吞掉所有异常，保证 webhook 恒 200。
 * @param {Record<string, any>} update Telegram update 对象。
 * @param {{DB?: D1Database}} env Worker 环境。
 * @param {import('./config.js').BotConfig} cfg 归一化配置。
 * @returns {Promise<void>} 无返回值。
 */
export async function handleUpdate(update, env, cfg) {
  try {
    if (update === null || typeof update !== 'object' || cfg.botToken === '') return;
    if (env === null || env === undefined || env.DB === undefined) {
      console.error('[moderation] missing D1 binding "DB"');
      return;
    }

    // 按钮回调必须最早分流：它既没有 message.text（会被 selectMessage 丢掉），
    // 也不该走 isCandidateMessage / 关键字匹配 / 权限自检那一整套。
    if (update.callback_query !== undefined && update.callback_query !== null) {
      await handleCallbackQuery(update, env, cfg);
      return;
    }

    if (update.my_chat_member !== undefined || update.chat_member !== undefined) {
      await handleChatMemberEvent(update, cfg);
      return;
    }

    const message = selectMessage(update, cfg);
    if (message === null || !isCandidateMessage(message)) return;
    const text = extractText(message);
    if (!cfg.keyword.test(text)) return;

    const chatId = Number(message.chat.id);
    const from = message.from;
    const userId = Number(from.id);
    if (!Number.isFinite(chatId) || !Number.isFinite(userId)) return;

    const now = unixSeconds();
    // 先抢占 update_id：Telegram 重投同一 update 时直接返回，连权限查询都省掉。
    const claimed = await claimUpdate(env.DB, {
      updateId: Number(update.update_id),
      chatId,
      messageId: Number(message.message_id),
      userId,
      now,
    });
    if (!claimed) {
      console.log(`[moderation] duplicate update ${update.update_id} ignored`);
      return;
    }

    const botId = await getBotId(cfg.botToken);
    if (userId === botId) return;

    if (!(await ensureRights(cfg, chatId))) {
      console.log(`[moderation] no rights in chat ${chatId}, silent skip`);
      return;
    }

    // 管理员/群主也计数：否则群主连发 3 条就测不出 1/2/3 个疗程的文案。
    const privileged = await isPrivilegedTarget(cfg, chatId, userId);
    const nowDate = new Date();
    const day = dayKey(nowDate, cfg.tzName);
    const count = await bumpViolation(env.DB, {
      chatId,
      userId,
      day,
      userName: displayName(from),
      username: typeof from.username === 'string' ? from.username : '',
      now,
    });
    // 时长按当日序号翻倍（5/10/20/40…），疗程数就是序号本身，两者口径不同。
    const tierMinutes = getTierMinutes(count, cfg.baseMuteMinutes, cfg.muteMaxMinutes);
    const courses = coursesFromMinutes(tierMinutes, cfg.baseMuteMinutes);
    const untilTs = resolveUntilTs(now, tierMinutes, nowDate, cfg.tzName);
    const actualMinutes = Math.max(1, Math.round((untilTs - now) / 60));

    await tryDeleteMessage(cfg.botToken, chatId, Number(message.message_id));

    // 管理员/群主跳过禁言（Telegram 不允许），删除与提醒照旧；普通成员禁言失败则不发提醒（不谎报）。
    let muted = false;
    if (!privileged) {
      if (!(await tryRestrictMember(cfg.botToken, chatId, userId, untilTs))) {
        invalidatePermissionCache(chatId);
        return;
      }
      muted = true;
    }

    const noticeText = renderNotice({
      template: cfg.noticeTemplate, userId: from.id, name: displayName(from), reason: cfg.keyword.label,
      courses, minutes: tierMinutes, actualMinutes, privileged, untilTs, tzName: cfg.tzName,
    });

    // 只有**真的被禁言**的病人才发“互动病历”（挂按钮 + 建会话）；管理员通知保持原样无按钮。
    let sessionId = 0;
    if (muted) {
      // 同一患者同一天再次犯病：先把此前还 active 的旧病历关掉（撤按钮 + 提示已出院），失败只记日志。
      await closeStaleSessions({ db: env.DB, token: cfg.botToken, chatId, userId, now, tzName: cfg.tzName });
      sessionId = await openSession({ db: env.DB, chatId, userId, baseText: noticeText, untilTs, now });
    }

    const notice = await trySendNotice({
      cfg,
      chatId,
      text: noticeText,
      replyMarkup: sessionId > 0 ? buildNoticeKeyboard(sessionId) : undefined,
    });
    if (sessionId > 0) await finalizeSession({ db: env.DB, sessionId, messageId: notice.messageId, now });

    console.log(
      `[moderation] chat=${chatId} user=${userId} day=${day} count=${count} tier=${tierMinutes}min ` +
        `actual=${actualMinutes}min until=${untilTs} privileged=${privileged} muted=${muted} ` +
        `session=${sessionId} notice=${notice.messageId}`,
    );
  } catch (err) {
    console.error('[moderation] handleUpdate failed', err instanceof Error ? err.stack : String(err));
  }
}
