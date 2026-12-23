/**
 * @file 互动病历：病历通知的按钮（加大药量 / 申请出院）、名单渲染、旧病历关闭、按钮回调处理。
 *
 * 三条硬约束（任何分支都不能破）：
 * 1) **每人每张病历只能参与一次** —— 交给 `mute_actions` 的主键 (session_id, user_id)，
 *    `INSERT OR IGNORE` 的 changes 直接判定输赢，应用层不加锁；
 * 2) **没有生效就不记账** —— Telegram restrict 失败时把刚插入的参与记录删掉并给错误 toast；
 * 3) **回调处理绝不向上抛** —— webhook 必须恒 200（与 moderation.handleUpdate 的约定一致）。
 *
 * 时长口径（「加大药量」与「申请出院」**各自独立**按参与先后递增）：
 * 第 1 个点「加大药量」的人 +1 分钟、第 2 个 +2 分钟……第 k 个 +k 分钟，即
 * `min(旧 until + k*60, 本地当日 23:59:59)`，且任何下发出去的 until_date 都必须距当前 >= 30 秒
 * （Telegram 把 <30 秒的当成**永久禁言**，见 nextDoseUntil）；
 * 「申请出院」同理但独立计数：第 k 个 -k 分钟，减到不足以安全设置（<= now+30s）就立即解禁。
 * 注意解禁路径**不能**套用 resolveUntilTs 的 now+60 抬升逻辑，否则点“申请出院”反而延长时间。
 *
 * 卡片上的「疗程」行（`⏱ <b>疗程</b>: 5分钟（10:05 自动出院）`）在每次刷新时按
 * **累计增量的净额**重算成算式（`5+1分钟` / `5-3分钟`，净 0 回落到 `5分钟`）：
 * 加大药量有 d 人参与 → 累计加时 1+2+…+d = d(d+1)/2 分钟；申请出院有 r 人参与 →
 * 累计减时 r(r+1)/2 分钟；两者之差即算式里的净额。括号里的时刻同步成当前真实的 until。
 * base_text 永远保持原始模板，不回写，所以多次刷新不会叠加漂移；
 * 运维自定义模板匹配不到该行时只跳过替换，绝不改动原文。
 *
 * ── 并发不变量（DB 是唯一事实源）──────────────────────────────────────────────
 * `mute_sessions.until_ts / status` 的唯一写入口是 CAS（`WHERE status='active' AND until_ts=?`
 * 或 `WHERE status='active'`）。顺序是「先读 → 算目标 → 调 Telegram → CAS 抢占」，因此一旦
 * CAS 落空，本请求对 Telegram 的那次写入就是**没有落地**的脏写，必须在同一请求内对齐回
 * DB 的真实状态，绝不允许出现“DB 说已出院/已结束 + 卡片已撤按钮，Telegram 侧却仍禁言着”
 * 这种线上无法自愈的终态。CAS 落空后的处理是统一的“先对齐、再决定”：
 *   - 重读 fresh 仍 active → 先 `syncTelegramToUntil` 把 Telegram 拉回 fresh.until_ts（清脏写），
 *     再用 fresh 重算目标重试一次（dose 重算 `fresh + 本次步长`，discharge 重算 `fresh - 本次步长`，
 *     都带 30 秒安全守卫）；本次步长在插入参与记录时就由序号定死，重试绝不重新算序号；
 *   - fresh 已 discharged → 对方已经把患者放出来了，本次禁言是多余的 → 解禁（幂等）补偿；
 *   - fresh 已 closed（被新病历顶掉）→ 以新 active 会话的 until_ts 为准重下一次，避免把
 *     新病历更长的禁言改短；
 *   - 重试也没落地（Telegram 失败 / 第二次 CAS 仍落空）→ CAS 回滚到点击前的 until_ts，
 *     删掉参与记录并回错误 toast，**绝不谎报成功**；
 *   - 立即解禁路径同理：只有 `markSessionDischarged`（CAS active→discharged）拿到行才算成功，
 *     没拿到说明别人已经处理过，本次解禁是幂等的、无需补偿。
 *
 * 并发交错下的终态（两人同时点同一张病历，步长记作 s1/s2 = 各自序号 * 60）：
 *   dose + dose     → 赢家写 T+s1，输家 CAS 落空后对齐并重试 → T+s1+s2，两边都记名单；
 *   discharge + 减时 → 赢家写 T-s1，输家重试 → T-s1-s2（仍 > now+30 就继续禁言，否则解禁）；
 *   dose + 出院解禁 → 赢家解禁（status=discharged），输家 CAS 落空 → 补偿解禁，卡片只留“已出院”。
 */

import {
  addSessionAction,
  claimUpdate,
  closeMuteSession,
  compareAndSetSessionUntil,
  getMuteSession,
  listActiveMuteSessions,
  listSessionActions,
  markSessionDischarged,
  removeSessionAction,
  setSessionActionUntil,
} from './db.js';
import { displayName, stripBidiControls, userMention } from './format.js';
import { call, tryAnswerCallbackQuery, tryEditMessage, tryRestrictMember, tryUnmuteMember } from './telegram.js';
import { dayEndSeconds, formatClock, unixSeconds } from './time.js';

/** 参与动作：加大药量（第 k 个参与者 +k 分钟）。 */
export const ACTION_DOSE = 'dose';
/** 参与动作：申请出院（第 k 个参与者 -k 分钟）。 */
export const ACTION_DISCHARGE = 'discharge';

/** callback_data 前缀（mz = 门诊，避免与未来其它按钮冲突）。 */
const CALLBACK_PREFIX = 'mz:';
/** 加大药量的单位步长（秒）：本次序号 k 的人加 `k * 该值` 秒。 */
const DOSE_STEP_SECONDS = 60;
/** 申请出院的单位步长（秒）：本次序号 k 的人减 `k * 该值` 秒。 */
const DISCHARGE_STEP_SECONDS = 60;
/** 安全阈值：Telegram 把距当前 <30 秒的 until_date 当永久禁言，所以 <= now+30s 一律改为立即解禁。 */
const MIN_SAFE_SECONDS = 30;

/** 按钮文案（具体的加减分钟数只在 toast 里回显，按钮上不再显示）。 */
const DOSE_BUTTON_TEXT = '💉 加大药量';
const DISCHARGE_BUTTON_TEXT = '🏠 申请出院';

/** 撤按钮用：机器人 API 里 `{inline_keyboard: []}` 表示清空 inline keyboard。 */
const EMPTY_KEYBOARD = { inline_keyboard: [] };

/** 出院提示后缀（与名单行之间留一个空行）。 */
const DISCHARGED_SUFFIX = '\n\n🏥 <b>患者已出院</b>';

/** 名单为空时的兜底显示名（与 format.displayName 同口径）。 */
const FALLBACK_NAME = '无名氏';

/** 时区兜底值（与 config / time 保持一致）。 */
const FALLBACK_TZ_NAME = 'Asia/Shanghai';

/**
 * 病历正文里「疗程」行的替换目标（只认默认模板渲染出来的那一种形态）：
 * `⏱ <b>疗程</b>: 5分钟（10:05 自动出院）`。
 * 运维自定义模板匹配不到就跳过替换 —— 绝不能把别人的模板改坏。
 * 注意不加 g 标志：本正则会被多次复用，带 g 会留下 lastIndex 状态。
 */
const DOSAGE_LINE_RE = /⏱ <b>疗程<\/b>: (\d+)分钟（([^（）]*) 自动出院）/;

/**
 * 参与序号的累计效应对应的分钟数：第 k 个人加减 k 分钟，前 n 个人的累计变化
 * 就是 1+2+…+n = n(n+1)/2 分钟。
 * @param {number} count 该动作的参与人数。
 * @returns {number} 累计分钟数（非正数/非法一律按 0）。
 */
function accumulateMinutes(count) {
  const value = Number(count);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const n = Math.trunc(value);
  return (n * (n + 1)) / 2;
}

/**
 * 把「疗程」行改写成带净增量的算式，并把括号里的时刻同步成当前真实的 until。
 *
 * 口径：基础分钟取原文里匹配到的数字（如 5），不按点击次数倒推；
 * 净增量 = 加大药量的累计加时（d(d+1)/2） - 申请出院的累计减时（r(r+1)/2），
 * 正数写 `+n`、负数写 `-n`、0 则不带符号。
 * 净增量为 0 且时刻也没变时一个字符都不动，避免产生“无意义编辑”。
 * @param {string} text 病历正文。
 * @param {number} net 净增量（分钟，可负）。
 * @param {number} untilTs 当前直到时刻（unix 秒）；非法/<=0 表示拿不到，保留原文时间。
 * @param {string} tzName 渲染时刻用的 IANA 时区。
 * @returns {string} 改写后的正文（匹配不到时原样返回）。
 */
function applyDosageDelta(text, net, untilTs, tzName) {
  const match = DOSAGE_LINE_RE.exec(text);
  if (match === null) return text;

  const baseMinutes = match[1];
  const originUntil = match[2];

  const seconds = Number(untilTs);
  const untilText = Number.isFinite(seconds) && seconds > 0 ? formatClock(seconds, tzName) : originUntil;
  const delta = Number.isFinite(net) ? Math.trunc(net) : 0;
  const signed = delta === 0 ? '' : delta > 0 ? `+${delta}` : `-${Math.abs(delta)}`;

  if (signed === '' && untilText === originUntil) return text;

  const line = `⏱ <b>疗程</b>: ${baseMinutes}${signed}分钟（${untilText} 自动出院）`;
  return text.slice(0, match.index) + line + text.slice(match.index + match[0].length);
}

/**
 * 归一化时区名：空值/非字符串一律回落默认时区，避免 Intl 拿到空串。
 * @param {unknown} tzName 候选时区名。
 * @returns {string} 可安全使用的时区名。
 */
function normalizeTzName(tzName) {
  const value = typeof tzName === 'string' ? tzName.trim() : '';
  return value === '' ? FALLBACK_TZ_NAME : value;
}

/**
 * 结束分支刷新病历用的 until 快照（会话可能已被并发结束/删掉）。
 * @param {any | null} fresh CAS 落空后重读到的会话对象。
 * @returns {number} 合法的 until_ts；拿不到就返回 0（渲染时保留原文时间）。
 */
function resolveEndedUntil(fresh) {
  if (fresh === null || fresh === undefined) return 0;
  const value = Number(fresh.until_ts);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/**
 * 刷新病历用的 until 快照：优先用本次动作的结果值，缺失/非法时退回会话里的原值。
 * @param {any} outcome applyDose / applyDischarge 的返回值（含 untilTs）。
 * @param {any} session 会话对象。
 * @returns {number} until 快照（unix 秒），0 表示两个来源都拿不到。
 */
function refreshUntil(outcome, session) {
  const applied = Number(outcome === null || outcome === undefined ? NaN : outcome.untilTs);
  if (Number.isFinite(applied) && applied > 0) return Math.trunc(applied);
  const fallback = Number(session === null || session === undefined ? NaN : session.until_ts);
  return Number.isFinite(fallback) && fallback > 0 ? Math.trunc(fallback) : 0;
}

/**
 * 把异常压成一行可读文本。
 * @param {unknown} err 捕获到的异常。
 * @returns {string} 可读文本。
 */
function describeError(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 构造病历通知的 inline keyboard（两个按钮）。
 * @param {number} sessionId 病历会话 id。
 * @returns {{inline_keyboard: Array<Array<Record<string, string>>>}} reply_markup。
 */
export function buildNoticeKeyboard(sessionId) {
  const id = Number(sessionId);
  const safeId = Number.isFinite(id) && id > 0 ? Math.trunc(id) : 0;
  return {
    inline_keyboard: [
      [
        { text: DOSE_BUTTON_TEXT, callback_data: `${CALLBACK_PREFIX}d:${safeId}` },
        { text: DISCHARGE_BUTTON_TEXT, callback_data: `${CALLBACK_PREFIX}r:${safeId}` },
      ],
    ],
  };
}

/**
 * 解析 callback_data（形如 `mz:d:12` / `mz:r:12`）。
 * 非法数据返回 null —— 回调永远不回抛异常，调用方按“无效操作”回应。
 * @param {unknown} data callback_query.data。
 * @returns {{action: string, sessionId: number} | null} 解析结果。
 */
export function parseCallbackData(data) {
  if (typeof data !== 'string' || !data.startsWith(CALLBACK_PREFIX)) return null;
  const parts = data.split(':');
  if (parts.length !== 3) return null;

  let action = '';
  if (parts[1] === 'd') action = ACTION_DOSE;
  else if (parts[1] === 'r') action = ACTION_DISCHARGE;
  else return null;

  const sessionId = Number(parts[2]);
  if (!Number.isFinite(sessionId) || sessionId <= 0) return null;
  return { action, sessionId: Math.trunc(sessionId) };
}

/**
 * 参与者显示名：姓名优先，其次 @username，最后“无名氏”。
 * @param {{user_name?: string, username?: string}} action 参与记录。
 * @returns {string} 未转义的显示名。
 */
function participantName(action) {
  const name = action.user_name === null || action.user_name === undefined ? '' : String(action.user_name).trim();
  if (name !== '') return name;
  const username = action.username === null || action.username === undefined ? '' : String(action.username).trim();
  return username === '' ? FALLBACK_NAME : username;
}

/**
 * 点击者显示名。
 *
 * 匿名管理员 / 以频道身份发言时 Telegram 给的 `from` 是 GroupAnonymousBot（`is_bot: true`），
 * 直接 displayName 会变成「GroupAnonymousBot」很难看，因此这种情况下回退到
 * `message.sender_chat.title`；拿不到 title 再退回 displayName。
 * @param {{first_name?: string, last_name?: string, username?: string, is_bot?: boolean} | null} from 点击者。
 * @param {{sender_chat?: {title?: string}} | null} message 病历消息。
 * @returns {string} 未转义的显示名。
 */
function clickerName(from, message) {
  const anonymous = from !== null && from !== undefined && from.is_bot === true;
  const senderChat = message !== null && message !== undefined && message.sender_chat !== undefined ? message.sender_chat : null;
  const title = senderChat !== null && senderChat !== undefined && typeof senderChat.title === 'string' ? senderChat.title.trim() : '';
  if (anonymous && title !== '') return title;
  return displayName(from);
}

/**
 * 渲染病历正文：原始病历 + 名单行（+ 出院提示）。
 *
 * 名单行按点击时间顺序累积；两种名单互不排斥（不同用户可以分别点两种），
 * 但同一个用户只会出现在其中一行（由 `mute_actions` 主键保证）。
 * 没有任何点击时不追加空行。
 *
 * 「疗程」行（默认模板的 `5分钟（10:05 自动出院）`）会按**累计增量的净额**改写成
 * 算式（`5+1分钟` / `5-3分钟`，净 0 回落到 `5分钟`），并把括号里的时刻同步成当前真实的 until；
 * 每次渲染都从原始 baseText 重算，绝不回写 base_text，所以不会叠加漂移。
 * @param {Object} params 参数。
 * @param {string} params.baseText 病历原始 HTML 文本（保持原始模板，不被改写；渲染前会剔除 bidi 控制符）。
 * @param {Array<any>} params.actions 参与记录（按点击时间升序）。
 * @param {boolean} [params.discharged] 是否追加“患者已出院”。
 * @param {number} [params.untilTs] 当前直到时刻（unix 秒）；0/非法则保留原文时间。
 * @param {string} [params.tzName] 渲染时刻用的 IANA 时区（缺省 Asia/Shanghai）。
 * @returns {string} 可直接以 parse_mode=HTML 编辑的文本。
 */
export function renderSessionText({
  baseText,
  actions,
  discharged = false,
  untilTs = 0,
  tzName = FALLBACK_TZ_NAME,
}) {
  const list = Array.isArray(actions) ? actions : [];
  const doseMentions = [];
  const dischargeMentions = [];
  for (const item of list) {
    if (item === null || item === undefined) continue;
    const mention = userMention(item.user_id, participantName(item));
    if (item.action === ACTION_DOSE) doseMentions.push(mention);
    else if (item.action === ACTION_DISCHARGE) dischargeMentions.push(mention);
  }

  // 存量病历的 base_text 是历史渲染结果，可能已经把昵称里的 bidi 控制符（U+2067 等）烘焙进来；
  // 这里先剥离再渲染，历史卡片在下次按钮刷新 / 关闭重渲染时自动自愈，无需数据迁移。
  // 注意只剔控制符、不 trim 正文：模板里的换行与缩进必须原样保留。
  let text = stripBidiControls(baseText);
  // 第 k 个参与者加减 k 分钟 → d 人加药累计 +d(d+1)/2，r 人出院累计 -r(r+1)/2，两者相抵即算式净额。
  const netMinutes = accumulateMinutes(doseMentions.length) - accumulateMinutes(dischargeMentions.length);
  text = applyDosageDelta(text, netMinutes, untilTs, normalizeTzName(tzName));
  if (doseMentions.length > 0) text += `\n🩺 <b>专家会诊</b>: ${doseMentions.join('、')}`;
  if (dischargeMentions.length > 0) text += `\n🏠 <b>患者家属</b>: ${dischargeMentions.join('、')}`;
  if (discharged) text += DISCHARGED_SUFFIX;
  return text;
}

/**
 * 重复 / 互斥点击的拒绝文案。
 * @param {string} existingAction 该用户已记录的动作（空串表示查不到，按“已参与”处理）。
 * @param {string} wantedAction 本次点击想做的动作。
 * @returns {string} toast 文案。
 */
export function rejectToast(existingAction, wantedAction) {
  if (existingAction === ACTION_DOSE && wantedAction === ACTION_DISCHARGE) return '您已加大药量，不能再申请出院';
  if (existingAction === ACTION_DISCHARGE && wantedAction === ACTION_DOSE) return '您已申请出院，不能再加大药量';
  return '您已参与过本次会诊';
}

/**
 * 刷新病历消息：重渲染正文 + 按需保留/清空键盘。
 * @param {Object} params 参数。
 * @param {any} params.db D1 绑定。
 * @param {string} params.token Bot Token。
 * @param {any} params.session 会话对象。
 * @param {boolean} params.discharged 是否按“已出院”渲染（清空键盘 + 追加提示）。
 * @param {number} [params.untilTs] 当前直到时刻（unix 秒），用于同步「疗程」行的时间。
 * @param {string} [params.tzName] 渲染时刻用的 IANA 时区（缺省 Asia/Shanghai）。
 * @returns {Promise<boolean>} true 表示消息已是目标状态（含“内容未变化”）。
 */
async function refreshNotice({
  db,
  token,
  session,
  discharged,
  untilTs = 0,
  tzName = FALLBACK_TZ_NAME,
}) {
  if (session.notice_message_id <= 0) return false;
  try {
    const actions = await listSessionActions(db, session.session_id);
    const text = renderSessionText({
      baseText: session.base_text,
      actions,
      discharged,
      untilTs,
      tzName,
    });
    const markup = discharged ? EMPTY_KEYBOARD : buildNoticeKeyboard(session.session_id);
    const chatId = session.notice_chat_id > 0 ? session.notice_chat_id : session.chat_id;
    return await tryEditMessage(token, chatId, session.notice_message_id, text, markup);
  } catch (err) {
    console.warn(`[interaction] refreshNotice failed (session=${session.session_id}): ${describeError(err)}`);
    return false;
  }
}

/**
 * 按“已出院/已结束”收尾渲染：撤按钮 + 追加提示（幂等，失败只记日志）。
 * @param {Object} params 参数。
 * @param {any} params.db D1 绑定。
 * @param {string} params.token Bot Token。
 * @param {any} params.session 会话对象。
 * @param {number} [params.untilTs] 当前直到时刻；缺省用会话里的 until_ts。
 * @param {string} [params.tzName] 渲染时刻用的 IANA 时区（缺省 Asia/Shanghai）。
 * @returns {Promise<boolean>} true 表示编辑成功（或无需编辑）。
 */
async function refreshDischargedNotice({ db, token, session, untilTs, tzName = FALLBACK_TZ_NAME }) {
  const resolvedUntil = untilTs === undefined || untilTs === null ? session.until_ts : untilTs;
  return refreshNotice({
    db,
    token,
    session,
    discharged: true,
    untilTs: resolvedUntil,
    tzName,
  });
}

/**
 * 回滚一条参与记录（Telegram 侧动作失败时调用）。
 * @param {any} db D1 绑定。
 * @param {Object} params 参数。
 * @param {number} params.sessionId 会话 id。
 * @param {number} params.userId 参与人 id。
 * @param {string} params.action 动作。
 * @returns {Promise<void>} 无返回值。
 */
async function dropAction(db, { sessionId, userId, action }) {
  try {
    await removeSessionAction(db, { sessionId, userId, action });
  } catch (err) {
    console.error(`[interaction] removeSessionAction failed (session=${sessionId}, user=${userId}): ${describeError(err)}`);
  }
}

/**
 * 归一化本次动作的步长（秒）：非法/非正数回落到基数步长，避免出现 0 步长或 NaN。
 * @param {number} stepSeconds 候选步长（秒）。
 * @param {number} [unit=DOSE_STEP_SECONDS] 基数步长（秒）。
 * @returns {number} 可用步长（秒，>= 1）。
 */
function normalizeStep(stepSeconds, unit = DOSE_STEP_SECONDS) {
  const value = Number(stepSeconds);
  if (Number.isFinite(value) && value > 0) return Math.trunc(value);
  return unit > 0 ? Math.trunc(unit) : 60;
}

/**
 * 把步长（秒）换算成 toast 里展示的分钟数。
 * @param {number} stepSeconds 本次动作的步长（秒）。
 * @returns {number} 分钟数（>= 1）。
 */
function stepMinutes(stepSeconds) {
  const minutes = Math.round(normalizeStep(stepSeconds) / 60);
  return minutes >= 1 ? minutes : 1;
}

/**
 * 在参与记录里定位“本次用户 + 本次动作”的 1-based 序号，以及该动作的记录总数。
 *
 * 序号口径：把参与记录（`listSessionActions` 的既有排序：created_at ASC, rowid ASC）
 * 按 action 过滤后，某条记录在其中的位置即它的序号 —— 即“第 k 个点的人加减 k 分钟”。
 * 两种动作各自独立排序计数（加大药量的第 1 人与申请出院的第一人都是 1）。
 * @param {Array<any>} actions 参与记录（点击顺序）。
 * @param {number} userId 本次参与人 id。
 * @param {string} action 本次动作。
 * @returns {{rank: number, total: number}} rank: 1-based 序号（0 表示列表里定位不到）；total: 该动作的记录数。
 */
export function resolveActionRank(actions, userId, action) {
  const list = Array.isArray(actions) ? actions : [];
  let total = 0;
  let rank = 0;
  for (const item of list) {
    if (item === null || item === undefined) continue;
    if (item.action !== action) continue;
    total += 1;
    if (rank === 0 && Number(item.user_id) === Number(userId)) rank = total;
  }
  return { rank, total };
}

/**
 * 取本次参与者的序号（读库失败或定位不到时给出安全兜底，绝不返回 0）。
 * @param {any} db D1 绑定。
 * @param {number} sessionId 会话 id。
 * @param {number} userId 参与人 id。
 * @param {string} action 本次动作。
 * @returns {Promise<number>} 1-based 序号（>= 1）。
 */
async function resolveSeat(db, sessionId, userId, action) {
  try {
    const actions = await listSessionActions(db, sessionId);
    const { rank, total } = resolveActionRank(actions, userId, action);
    if (rank > 0) return rank;
    // 兜底：刚插入的记录没读到（读延迟 / 并发里被挤掉）时按该动作现有记录数计，至少算第 1 个。
    return total > 0 ? total : 1;
  } catch (err) {
    console.warn(`[interaction] resolve seat failed (session=${sessionId}, user=${userId}): ${describeError(err)}`);
    return 1;
  }
}

/**
 * 回填本次参与记录的 until_ts_after 快照（best-effort，失败只记日志）。
 *
 * 序号决定步长，而序号要等 `addSessionAction` 之后才能读出来，所以插入时先占位 0，
 * 等本次动作真实落地（或确实 capped / ended）后再把最终 until 写回去。
 * @param {any} db D1 绑定。
 * @param {Object} params 参数。
 * @param {number} params.sessionId 会话 id。
 * @param {number} params.userId 参与人 id。
 * @param {string} params.action 动作。
 * @param {number} params.untilTs 本次动作后的 until 快照（0 = 立即解禁）。
 * @returns {Promise<void>} 无返回值。
 */
async function recordActionUntil(db, { sessionId, userId, action, untilTs }) {
  try {
    await setSessionActionUntil(db, {
      sessionId,
      userId,
      action,
      untilTsAfter: Number.isFinite(Number(untilTs)) && Number(untilTs) > 0 ? Math.trunc(Number(untilTs)) : 0,
    });
  } catch (err) {
    console.warn(
      `[interaction] setSessionActionUntil failed (session=${sessionId}, user=${userId}, action=${action}): ${describeError(err)}`,
    );
  }
}

/**
 * 算“加大药量”后的 until，并守住 Telegram 的 30 秒红线。
 *
 * 两步：先按“旧值 + 本次步长 并截到本地当日 23:59:59”算上限后的值；再做安全下限 ——
 * Telegram 把距当前 <30 秒的 until_date 当**永久禁言**，所以一旦目标距 now 不足 30 秒，
 * 就抬到 now+本次步长（与 moderation.resolveUntilTs 同口径：宁可略微越过午夜，也不能把用户永久封掉）。
 * 最后与旧值取大：抬升/截断后若并不比原值更晚，就没有“加时”可言，调用方按“已到上限”处理。
 * @param {number} oldUntil 旧解禁时刻（unix 秒）。
 * @param {number} now 当前 unix 秒。
 * @param {number} dayEndTs 本地当日 23:59:59 的 unix 秒。
 * @param {number} [stepSeconds=DOSE_STEP_SECONDS] 本次参与者的步长（秒）= 序号 * 单位步长。
 * @returns {number} 目标解禁时刻（<= oldUntil 表示“已到上限，别动时长”）。
 */
function nextDoseUntil(oldUntil, now, dayEndTs, stepSeconds = DOSE_STEP_SECONDS) {
  const step = normalizeStep(stepSeconds);
  const capped = Math.min(oldUntil + step, dayEndTs);
  const safe = capped - now < MIN_SAFE_SECONDS ? now + step : capped;
  return Math.max(safe, oldUntil);
}

/**
 * 把 until_ts 从 fromUntil CAS 回 toUntil（回滚本次点击对库的影响）。
 * @param {any} db D1 绑定。
 * @param {Object} params 参数。
 * @param {number} params.sessionId 会话 id。
 * @param {number} params.fromUntil 当前库里的值（CAS 期望值）。
 * @param {number} params.toUntil 要恢复成的值（点击前的旧值）。
 * @returns {Promise<boolean>} true 表示已回滚。
 */
async function rollbackUntil(db, { sessionId, fromUntil, toUntil }) {
  try {
    const restored = await compareAndSetSessionUntil(db, { sessionId, expectedUntilTs: fromUntil, newUntilTs: toUntil });
    if (!restored) console.warn(`[interaction] rollback until missed (session=${sessionId}, ${fromUntil}->${toUntil})`);
    return restored;
  } catch (err) {
    console.warn(`[interaction] rollback until failed (session=${sessionId}): ${describeError(err)}`);
    return false;
  }
}

/**
 * 把 Telegram 侧的禁言时刻拉回 DB 的 until（清掉本次请求留下的脏写）。
 *
 * 任何一次 CAS 落空都意味着“刚才那次 restrict 没有赢得 CAS”，DB 是唯一事实源，
 * 所以重试/收尾之前必须先把 Telegram 侧对齐到 DB 的当前值。
 * 距 now 不足 30 秒的值不能下发（会被 Telegram 当永久禁言），这种情况直接解禁。
 * @param {Object} params 参数。
 * @param {string} params.token Bot Token。
 * @param {any} params.session 会话对象。
 * @param {number} params.untilTs DB 的当前 until_ts。
 * @param {number} params.now 当前 unix 秒。
 * @returns {Promise<boolean>} true 表示已对齐。
 */
async function syncTelegramToUntil({ token, session, untilTs, now }) {
  if (untilTs - now < MIN_SAFE_SECONDS) {
    return tryUnmuteMember(token, session.chat_id, session.user_id);
  }
  return tryRestrictMember(token, session.chat_id, session.user_id, untilTs);
}

/**
 * 并发补偿：CAS 落空后发现会话已被别人结束（discharged / closed）——我们刚下发过的那次
 * restrictChatMember 就成了脏写，必须把 Telegram 侧修正回 DB 的真实状态。
 *
 * - discharged：对方已经把患者放出来了 → 本次禁言是多余的 → 再发一次解禁（幂等）；
 * - closed：旧病历被新病历顶掉，新病历有自己的 until_ts → 以新 active 会话的值为准重下一次，
 *   否则“旧 until + 60”可能把新病历更长的禁言改短；
 * - 查不到会话 / 没有后继 active 会话：只记日志，不敢乱动 Telegram 侧。
 * @param {Object} params 参数。
 * @param {any} params.db D1 绑定。
 * @param {string} params.token Bot Token。
 * @param {any} params.session 本请求读到的会话对象。
 * @param {any | null} params.fresh CAS 落空后重读到的会话对象。
 * @returns {Promise<void>} 无返回值。
 */
async function compensateEndedSession({ db, token, session, fresh }) {
  try {
    if (fresh !== null && fresh.status === 'discharged') {
      const muted = await tryUnmuteMember(token, session.chat_id, session.user_id);
      console.log(`[interaction] compensate discharged session=${session.session_id} unmute=${muted}`);
      return;
    }
    if (fresh !== null && fresh.status === 'closed') {
      const active = await listActiveMuteSessions(db, session.chat_id, session.user_id);
      const successor = active.length > 0 ? active[active.length - 1] : null;
      if (successor === null) {
        console.warn(`[interaction] compensate closed session=${session.session_id}: no active successor, keep Telegram as is`);
        return;
      }
      const now = unixSeconds();
      // 后继病历也快到期了（<30 秒）：不能再下发那个 until_date（会被当永久禁言），直接解禁。
      const restored =
        successor.until_ts - now >= MIN_SAFE_SECONDS
          ? await tryRestrictMember(token, session.chat_id, session.user_id, successor.until_ts)
          : await tryUnmuteMember(token, session.chat_id, session.user_id);
      console.log(`[interaction] compensate closed session=${session.session_id} -> session=${successor.session_id} ok=${restored}`);
      return;
    }
    console.warn(`[interaction] compensate skipped: session=${session.session_id} has unknown state`);
  } catch (err) {
    console.warn(`[interaction] compensate ended session failed (session=${session.session_id}): ${describeError(err)}`);
  }
}

/**
 * 执行“加大药量”：旧 until + 本次步长（第 k 个参与者 +k 分钟），截到本地当日 23:59:59，
 * 并守住 30 秒安全下限。重试分支沿用同一用户对应的步长，绝不重新算序号。
 * @param {Object} params 参数。
 * @param {any} params.db D1 绑定。
 * @param {string} params.token Bot Token。
 * @param {any} params.session 会话对象（status 必为 active，且 now < until_ts）。
 * @param {number} params.now 当前 unix 秒。
 * @param {number} params.dayEndTs 本地当日 23:59:59 的 unix 秒。
 * @param {number} [params.stepSeconds] 本次参与者的步长（秒）；缺省按一个单位步长。
 * @returns {Promise<{status: string, toast: string, untilTs?: number}>} status: extended | capped | ended | failed；
 *   untilTs 是本次点击后**真实生效**的直到时刻（供病历卡片同步显示时间）。
 */
async function applyDose({ db, token, session, now, dayEndTs, stepSeconds = DOSE_STEP_SECONDS }) {
  const oldUntil = session.until_ts;
  const step = normalizeStep(stepSeconds);
  const minutes = stepMinutes(step);
  const target = nextDoseUntil(oldUntil, now, dayEndTs, step);

  // 已顶到当日上限（或被截/抬升后不再更晚）：名单照记（用户确实参加了会诊），
  // 但时长不变、不发多余的 API 调用。
  if (target <= oldUntil) {
    return { status: 'capped', toast: '已达当日上限，时长不变', untilTs: oldUntil };
  }

  if (!(await tryRestrictMember(token, session.chat_id, session.user_id, target))) {
    return { status: 'failed', toast: '加大药量失败，请稍后再试' };
  }

  let applied = await compareAndSetSessionUntil(db, {
    sessionId: session.session_id,
    expectedUntilTs: oldUntil,
    newUntilTs: target,
  });
  /** 本次点击最终落地的直到时刻（重试分支会改成 retryTarget）。 */
  let finalUntil = target;

  if (!applied) {
    // CAS 落空 = 并发玩家抢先改了 until_ts / 结束了会话：重读后再决定重试还是补偿。
    const fresh = await getMuteSession(db, session.session_id);
    if (fresh === null || fresh.status !== 'active') {
      await compensateEndedSession({ db, token, session, fresh });
      const endedToast = fresh !== null && fresh.status === 'discharged' ? '患者已出院' : '本次会诊已结束';
      return { status: 'ended', toast: endedToast, untilTs: resolveEndedUntil(fresh) };
    }

    // 先把 Telegram 侧拉回 DB 的 fresh 值（清掉本次“没赢得 CAS”的脏写），再基于 fresh 重试。
    const synced = await syncTelegramToUntil({ token, session, untilTs: fresh.until_ts, now });
    if (!synced) console.warn(`[interaction] dose re-sync failed (session=${session.session_id})`);

    // 重试沿用同一用户对应的步长（序号在插入参与记录时就定死了，不随并发改变）。
    const retryTarget = nextDoseUntil(fresh.until_ts, now, dayEndTs, step);
    if (retryTarget > fresh.until_ts) {
      if (await tryRestrictMember(token, session.chat_id, session.user_id, retryTarget)) {
        applied = await compareAndSetSessionUntil(db, {
          sessionId: session.session_id,
          expectedUntilTs: fresh.until_ts,
          newUntilTs: retryTarget,
        });
        if (applied) finalUntil = retryTarget;
      }
    } else {
      // 重读后发现已经到当日上限：本次点击不再加时（名单照记）。
      return { status: 'capped', toast: '已达当日上限，时长不变', untilTs: fresh.until_ts };
    }

    if (!applied) {
      // 重试也没落地（Telegram 失败 / 第二次 CAS 仍落空）：绝不谎报成功 ——
      // 把 until_ts 回滚到点击前的值（调用方还会删掉参与记录并回错误 toast）。
      // 终态说明：Telegram 侧停在刚才 re-sync 过的 fresh.until_ts（> 回滚后的旧值），
      // 即最坏情况下患者比 DB 多禁言一个步长；这是“宁可多留几分钟也不谎报成功”的取舍，
      // 且下一次点击会走 `now >= until_ts` / getChatMember 检查自动解禁自愈。
      console.warn(`[interaction] dose retry missed (session=${session.session_id})`);
      await rollbackUntil(db, {
        sessionId: session.session_id,
        fromUntil: fresh.until_ts,
        toUntil: oldUntil,
      });
      return { status: 'failed', toast: '加大药量失败，请稍后再试' };
    }
  }

  console.log(
    `[interaction] dose session=${session.session_id} step=${step}s until=${oldUntil}->${finalUntil} left=${finalUntil - now}s`,
  );
  return { status: 'extended', toast: `已加大药量 ${minutes} 分钟`, untilTs: finalUntil };
}

/**
 * 患者此刻是否仍处于禁言状态。
 *
 * 光看库里的 until_ts 不够：管理员可能提前手工解禁、Telegram 侧也可能已到期，
 * 这时再加减时间就是错的（“申请出院”反而会把人重新禁言）。所以点按钮时再问一次
 * getChatMember：status=restricted 才算还在住院。查不到（网络/权限问题）按“仍在禁言”
 * 处理，保持与旧逻辑一致的保守行为。
 * @param {string} token Bot Token。
 * @param {number} chatId 群 ID。
 * @param {number} userId 患者 id。
 * @returns {Promise<boolean>} true 表示仍在禁言（或无法判断）。
 */
async function isPatientStillRestricted(token, chatId, userId) {
  try {
    const member = await call(token, 'getChatMember', { chat_id: chatId, user_id: userId });
    if (member === null || member === undefined) return true;
    return member.status === 'restricted';
  } catch (err) {
    console.warn(`[interaction] getChatMember(patient) failed: ${describeError(err)}`);
    return true;
  }
}

/**
 * 执行“申请出院”：旧 until - 本次步长（第 k 个申请出院的人 -k 分钟）；减到不足以安全设置就立即解禁。
 * 重试分支沿用同一用户对应的步长，绝不重新算序号。
 * @param {Object} params 参数。
 * @param {any} params.db D1 绑定。
 * @param {string} params.token Bot Token。
 * @param {any} params.session 会话对象（status 必为 active，且 now < until_ts）。
 * @param {number} params.now 当前 unix 秒。
 * @param {number} [params.stepSeconds] 本次参与者的步长（秒）；缺省按一个单位步长。
 * @returns {Promise<{status: string, toast: string, untilTs?: number}>} status: lifted | reduced | failed；
 *   untilTs 是本次点击后**真实生效**的直到时刻（立即解禁时为解禁时刻 now）。
 */
async function applyDischarge({ db, token, session, now, stepSeconds = DISCHARGE_STEP_SECONDS }) {
  const oldUntil = session.until_ts;
  const step = normalizeStep(stepSeconds, DISCHARGE_STEP_SECONDS);
  const minutes = stepMinutes(step);
  const reduced = oldUntil - step;

  // 减到安全阈值以内（<= now+30s）：立即解禁。
  // 严禁套用 now+60 抬升逻辑，否则“申请出院”会变成“延长住院”。
  if (reduced <= now + MIN_SAFE_SECONDS) {
    if (!(await tryUnmuteMember(token, session.chat_id, session.user_id))) {
      return { status: 'failed', toast: '申请出院失败，请稍后再试' };
    }
    // 解禁是幂等的：CAS（active->discharged）没拿到行说明别人已经先出院了，无需补偿。
    const applied = await markSessionDischarged(db, { sessionId: session.session_id, untilTs: now, now });
    if (!applied) console.warn(`[interaction] discharge transition missed (session=${session.session_id})`);
    console.log(
      `[interaction] discharge session=${session.session_id} step=${step}s until=${oldUntil}->${now} lifted=true`,
    );
    return { status: 'lifted', toast: '患者已出院，恢复发言', untilTs: now };
  }

  if (!(await tryRestrictMember(token, session.chat_id, session.user_id, reduced))) {
    return { status: 'failed', toast: '申请出院失败，请稍后再试' };
  }

  let applied = await compareAndSetSessionUntil(db, {
    sessionId: session.session_id,
    expectedUntilTs: oldUntil,
    newUntilTs: reduced,
  });
  /** 本次点击最终落地的直到时刻（重试分支会改成 retryReduced）。 */
  let finalUntil = reduced;

  if (!applied) {
    // CAS 落空 = 并发玩家抢先改了 until_ts / 结束了会话。
    const fresh = await getMuteSession(db, session.session_id);
    if (fresh === null || fresh.status !== 'active') {
      await compensateEndedSession({ db, token, session, fresh });
      const endedToast = fresh !== null && fresh.status === 'discharged' ? '患者已出院' : '本次会诊已结束';
      return { status: 'lifted', toast: endedToast, untilTs: resolveEndedUntil(fresh) };
    }

    // 先把 Telegram 侧拉回 DB 的 fresh 值（清掉本次“没赢得 CAS”的脏写），再基于 fresh 重试。
    const synced = await syncTelegramToUntil({ token, session, untilTs: fresh.until_ts, now });
    if (!synced) console.warn(`[interaction] discharge re-sync failed (session=${session.session_id})`);

    // 重试沿用同一用户对应的步长（序号在插入参与记录时就定死了，不随并发改变）。
    const retryReduced = fresh.until_ts - step;
    if (retryReduced > now + MIN_SAFE_SECONDS) {
      if (await tryRestrictMember(token, session.chat_id, session.user_id, retryReduced)) {
        applied = await compareAndSetSessionUntil(db, {
          sessionId: session.session_id,
          expectedUntilTs: fresh.until_ts,
          newUntilTs: retryReduced,
        });
        if (applied) finalUntil = retryReduced;
      }
    } else if (await tryUnmuteMember(token, session.chat_id, session.user_id)) {
      await markSessionDischarged(db, { sessionId: session.session_id, untilTs: now, now });
      return { status: 'lifted', toast: '患者已出院，恢复发言', untilTs: now };
    }

    if (!applied) {
      // 重试也没落地：回滚到点击前的 until_ts，并让调用方删参与记录 + 回错误 toast。
      // 与 dose 同一取舍：Telegram 侧停在 re-sync 过的 fresh.until_ts，宁可多禁几分钟也不谎报。
      console.warn(`[interaction] discharge retry missed (session=${session.session_id})`);
      await rollbackUntil(db, {
        sessionId: session.session_id,
        fromUntil: fresh.until_ts,
        toUntil: oldUntil,
      });
      return { status: 'failed', toast: '申请出院失败，请稍后再试' };
    }
  }

  console.log(
    `[interaction] discharge session=${session.session_id} step=${step}s until=${oldUntil}->${finalUntil} lifted=false`,
  );
  return { status: 'reduced', toast: `已减少 ${minutes} 分钟住院时间`, untilTs: finalUntil };
}

/**
 * 关闭某患者在某群的全部旧病历（同一天再次违规生成新病历时调用）。
 *
 * 每条旧病历消息：撤按钮 + 追加“患者已出院”，会话状态置为 closed。
 * 编辑失败（消息太旧 / 已被删 / 无权）只记日志，绝不阻断新病历流程。
 * @param {Object} params 参数。
 * @param {any} params.db D1 绑定。
 * @param {string} params.token Bot Token。
 * @param {number} params.chatId 群 ID。
 * @param {number} params.userId 患者 id。
 * @param {number} params.now 当前 unix 秒。
 * @param {string} [params.tzName] 渲染时刻用的 IANA 时区（缺省 Asia/Shanghai，兼容旧调用）。
 * @returns {Promise<number>} 实际关闭的会话条数。
 */
export async function closeStaleSessions({ db, token, chatId, userId, now, tzName = FALLBACK_TZ_NAME }) {
  let sessions = [];
  try {
    sessions = await listActiveMuteSessions(db, chatId, userId);
  } catch (err) {
    console.warn(`[interaction] listActiveMuteSessions failed (chat=${chatId}, user=${userId}): ${describeError(err)}`);
    return 0;
  }

  let closed = 0;
  for (const session of sessions) {
    try {
      // 先落状态再编辑：编辑失败也不能让旧病历永远 active（否则每次违规都要重试一遍）。
      await closeMuteSession(db, { sessionId: session.session_id, status: 'closed', now });
      await refreshDischargedNotice({ db, token, session, untilTs: session.until_ts, tzName });
      closed += 1;
    } catch (err) {
      console.warn(`[interaction] close stale session failed (session=${session.session_id}): ${describeError(err)}`);
    }
  }
  if (closed > 0) console.log(`[interaction] closed ${closed} stale session(s) (chat=${chatId}, user=${userId})`);
  return closed;
}

/**
 * 处理按钮回调（callback_query）。
 *
 * 所有分支都会调用一次 answerCallbackQuery（否则客户端一直转圈）；
 * 内部吞掉全部异常，保证 webhook 恒 200。
 * @param {Record<string, any>} update Telegram update（含 callback_query）。
 * @param {{DB?: D1Database}} env Worker 环境。
 * @param {import('./config.js').BotConfig} cfg 归一化配置。
 * @returns {Promise<void>} 无返回值。
 */
export async function handleCallbackQuery(update, env, cfg) {
  const query =
    update !== null && typeof update === 'object' && update.callback_query !== null && update.callback_query !== undefined
      ? update.callback_query
      : null;
  if (query === null || typeof query !== 'object') return;

  const rawQueryId = query.id === null || query.id === undefined ? '' : String(query.id);
  const queryId = rawQueryId === '' ? `cbq-${String(update.update_id ?? 0)}` : rawQueryId;

  // answerCallbackQuery 只发一次：重复回应会被 Telegram 400（query is too old）。
  let answered = false;
  const answer = async (text) => {
    if (answered) return;
    answered = true;
    await tryAnswerCallbackQuery(cfg.botToken, queryId, text);
  };

  try {
    const parsed = parseCallbackData(typeof query.data === 'string' ? query.data : '');
    if (parsed === null) {
      console.warn('[interaction] unknown callback data, ignored');
      await answer('无效操作');
      return;
    }

    const message = query.message === null || query.message === undefined ? null : query.message;
    const from = query.from === null || query.from === undefined ? null : query.from;
    const chatId = Number(message !== null && message.chat !== null && message.chat !== undefined ? message.chat.id : NaN);
    const userId = Number(from !== null ? from.id : NaN);
    if (!Number.isFinite(chatId) || !Number.isFinite(userId)) {
      console.warn('[interaction] callback query missing chat/from, ignored');
      await answer('无效操作');
      return;
    }

    const db = env.DB;
    const now = unixSeconds();
    const messageId = message !== null && Number.isFinite(Number(message.message_id)) ? Number(message.message_id) : 0;
    const updateId = Number.isFinite(Number(update.update_id)) ? Number(update.update_id) : 0;

    // 同一 update 重投直接挡掉（连查询都省）；同一用户重复点击另有 mute_actions 唯一约束兜底。
    const claimed = await claimUpdate(db, { updateId, chatId, messageId, userId, now });
    if (!claimed) {
      console.log(`[interaction] duplicate callback update ${updateId} ignored`);
      await answer('本次会诊结果已更新');
      return;
    }

    const session = await getMuteSession(db, parsed.sessionId);
    if (session === null) {
      console.warn(`[interaction] session ${parsed.sessionId} not found`);
      await answer('病历不存在');
      return;
    }
    if (session.chat_id !== chatId) {
      console.warn(`[interaction] chat mismatch (session=${session.session_id}, chat=${chatId}, session.chat=${session.chat_id})`);
      await answer('病历不属于本群');
      return;
    }

    // 已出院 / 已关闭：兜底撤按钮（按钮理论上已撤，可能因客户端缓存或竞态仍触发）。
    if (session.status !== 'active') {
      await refreshDischargedNotice({ db, token: cfg.botToken, session, tzName: cfg.tzName });
      await answer('本次会诊已结束');
      return;
    }

    // 患者其实已经到期（或已被管理员提前解禁）：不再加减时间，直接按“已出院”收尾。
    if (now >= session.until_ts) {
      await markSessionDischarged(db, { sessionId: session.session_id, untilTs: session.until_ts, now });
      await refreshDischargedNotice({ db, token: cfg.botToken, session, tzName: cfg.tzName });
      await answer('患者已出院');
      return;
    }
    if (!(await isPatientStillRestricted(cfg.botToken, session.chat_id, session.user_id))) {
      console.log(`[interaction] session=${session.session_id} patient no longer restricted, treat as discharged`);
      await markSessionDischarged(db, { sessionId: session.session_id, untilTs: session.until_ts, now });
      await refreshDischargedNotice({ db, token: cfg.botToken, session, tzName: cfg.tzName });
      await answer('患者已出院');
      return;
    }

    const dayEndTs = dayEndSeconds(new Date(now * 1000), cfg.tzName);

    // 抢参与资格：主键冲突（已参与过）会拿到 changes=0 => 重复/互斥点击。
    // until_ts_after 在此先占位 0 —— 步长由“本次用户的参与序号”决定，而序号要等插入
    // 之后重新读参与记录才定得下来，真实快照由 recordActionUntil 在动作落地后回填。
    const accepted = await addSessionAction(db, {
      sessionId: session.session_id,
      userId,
      action: parsed.action,
      userName: clickerName(from, message),
      username: typeof from.username === 'string' ? from.username : '',
      untilTsAfter: 0,
      now,
    });
    if (!accepted) {
      const actions = await listSessionActions(db, session.session_id);
      const mine = actions.find((item) => item.user_id === userId);
      await answer(rejectToast(mine === undefined ? '' : mine.action, parsed.action));
      return;
    }

    // 序号 = 本次用户在该动作参与顺序里的 1-based 位置 → 第 k 个人加/减 k 分钟。
    // 两种动作各自独立计数；定位不到时 resolveSeat 按该动作现有记录数兜底，绝不产生 0 步长。
    const seat = await resolveSeat(db, session.session_id, userId, parsed.action);
    const unit = parsed.action === ACTION_DOSE ? DOSE_STEP_SECONDS : DISCHARGE_STEP_SECONDS;
    const stepSeconds = Math.max(1, seat) * unit;

    if (parsed.action === ACTION_DOSE) {
      const outcome = await applyDose({
        db,
        token: cfg.botToken,
        session,
        now,
        dayEndTs,
        stepSeconds,
      });
      if (outcome.status === 'failed') {
        await dropAction(db, { sessionId: session.session_id, userId, action: ACTION_DOSE });
        await answer(outcome.toast);
        return;
      }
      // 病历卡片的「疗程」行要按本次真实结果同步时间（拿不到就退回会话里的原值）。
      const appliedUntil = refreshUntil(outcome, session);
      await recordActionUntil(db, {
        sessionId: session.session_id,
        userId,
        action: ACTION_DOSE,
        untilTs: appliedUntil,
      });
      await refreshNotice({
        db,
        token: cfg.botToken,
        session,
        discharged: outcome.status === 'ended',
        untilTs: appliedUntil,
        tzName: cfg.tzName,
      });
      await answer(outcome.toast);
      return;
    }

    const outcome = await applyDischarge({
      db,
      token: cfg.botToken,
      session,
      now,
      stepSeconds,
    });
    if (outcome.status === 'failed') {
      await dropAction(db, { sessionId: session.session_id, userId, action: ACTION_DISCHARGE });
      await answer(outcome.toast);
      return;
    }
    // 真的出院（已解禁）才撤按钮 + 打“患者已出院”；只是减了若干分钟则保留按钮继续会诊。
    const appliedUntil = refreshUntil(outcome, session);
    await recordActionUntil(db, {
      sessionId: session.session_id,
      userId,
      action: ACTION_DISCHARGE,
      untilTs: appliedUntil,
    });
    await refreshNotice({
      db,
      token: cfg.botToken,
      session,
      discharged: outcome.status === 'lifted',
      untilTs: appliedUntil,
      tzName: cfg.tzName,
    });
    await answer(outcome.toast);
  } catch (err) {
    console.error('[interaction] handleCallbackQuery failed', err instanceof Error ? err.stack : String(err));
    await answer('会诊处理失败，请稍后再试');
  }
}
