/**
 * @file 文本渲染：HTML 转义、显示名推导、患者提醒文案渲染、时长规则文案。
 *
 * 约定：模板本身是运维可控的（可以写 HTML），而模板里被替换进去的“数据”
 * 一律经过 HTML 转义，避免用户昵称里的 <>& 把消息打崩（Telegram 会直接
 * 返回 "can't parse entities" 导致提醒发不出去）。
 */

import { formatClock } from './time.js';

/** 时区兜底值（与 config / time 保持一致）。 */
const FALLBACK_TZ_NAME = 'Asia/Shanghai';

/**
 * 默认提醒模板：门诊病历风格（四行）。
 *
 * 只在两处定义一次（config.js 从这里 import），避免“默认值漂移”。
 * {reason} 出现两次（诊断行 + 派生 {punish} 里的说明），fillTemplate 一次扫描即可替换，
 * 且值已转义，名字里带 { 或 < 都不会出问题。
 */
export const DEFAULT_NOTICE_TEMPLATE = `👤 <b>患者</b>: {user}(<code>{id}</code>)
📋 <b>确诊</b>: 急性 <b>{reason}</b> 焦虑综合征
{punish}`;

/** HTML 实体映射表。 */
const HTML_ENTITIES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** 占位符匹配：一次扫描完成替换，避免替换进来的内容被二次解析。 */
const PLACEHOLDER_RE = /\{([a-zA-Z_]+)\}/g;

/**
 * Unicode 双向控制字符（bidi control characters）。
 *
 * 覆盖：U+061C (ALM)、U+200E (LRM)、U+200F (RLM)、U+202A–U+202E (LRE/RLE/PDF/LRO/RLO)、
 * U+2066–U+2069 (LRI/RLI/FSI/PDI)。
 *
 * 为什么要清：昵称里混入这些不可见字符（实测线上有 U+2067 RIGHT-TO-LEFT ISOLATE）时，
 * Telegram 客户端按 Unicode 双向算法排版，会把同一行后面的 `(88999176)` 重排到名字**前面**，
 * 看起来像“模板写反了”。渲染前剔除即可让昵称无法再污染整行方向。
 * 注意：零宽连接符 ZWJ（U+200D）等合法字符不在清理范围内。
 */
const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** HTML 敏感字符匹配。 */
const HTML_SENSITIVE_RE = /[&<>"']/g;

/**
 * 剔除文本里的 Unicode 双向控制字符。
 * @param {unknown} value 任意值。
 * @returns {string} 去掉 bidi 控制字符后的字符串。
 */
export function stripBidiControls(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(BIDI_CONTROL_RE, '');
}

/**
 * 转义 HTML 敏感字符（并先剔除 bidi 控制字符）。
 *
 * 这是所有渲染文本的统一出口（昵称、{reason}、状态页字段、webhook 诊断信息），
 * 因此 bidi 清理放这里即可覆盖病历患者行、会诊/家属名单、旧病历关闭、管理员通知等全部路径。
 * 反过来说：落库用的原始数据（violations.user_name 等）不走这里，保持原值以便取证。
 * @param {unknown} value 任意值。
 * @returns {string} 转义后的字符串。
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  const stripped = text.replace(BIDI_CONTROL_RE, '');
  // 剔除控制符后往往会留下悬空的首尾空白（`\u2067喵\u2067喵\u2067 \u2067` → `喵喵 `），
  // 这种情况下顺手 trim 掉；但只允许在**原文首尾本来就没有空白**时才 trim ——
  // 否则会连带剥掉调用方传入的合法首尾空格（如 `' Alice\u2067'` 必须仍是 `' Alice'`）。
  // 输入不含 bidi 控制符时（stripped === text）逐字节走旧逻辑，语义完全不变。
  const normalized = stripped === text ? text : text === text.trim() ? stripped.trim() : stripped;
  return normalized.replace(HTML_SENSITIVE_RE, (ch) => HTML_ENTITIES[ch]);
}

/**
 * 推导用户显示名：姓名优先，其次 @username，最后“无名氏”。
 * @param {{first_name?: string, last_name?: string, username?: string} | null | undefined} from Telegram User 对象。
 * @returns {string} 未转义的显示名。
 */
export function displayName(from) {
  if (from === null || from === undefined) return '无名氏';
  const first = String(from.first_name === undefined || from.first_name === null ? '' : from.first_name).trim();
  const last = String(from.last_name === undefined || from.last_name === null ? '' : from.last_name).trim();
  const full = last === '' ? first : `${first} ${last}`;
  if (full.trim() !== '') return full.trim();
  const username = String(from.username === undefined || from.username === null ? '' : from.username).trim();
  return username === '' ? '无名氏' : username;
}

/**
 * 生成指向用户资料的 HTML 链接（tg:// 协议，客户端内可直接点开）。
 * @param {number} userId 用户 ID。
 * @param {string} name 显示名（会自动转义）。
 * @returns {string} 形如 <a href="tg://user?id=1">名字</a>。
 */
export function userMention(userId, name) {
  const id = Number(userId);
  const safeId = Number.isFinite(id) ? String(Math.trunc(id)) : '0';
  return `<a href="tg://user?id=${safeId}">${escapeHtml(name)}</a>`;
}

/**
 * 单次扫描替换占位符；未知占位符原样保留。
 * @param {string} template 模板。
 * @param {Record<string, string>} values 占位符到最终文本的映射。
 * @returns {string} 渲染结果。
 */
function fillTemplate(template, values) {
  return String(template).replace(PLACEHOLDER_RE, (match, key) => {
    const replaced = values[key];
    return replaced === undefined ? match : replaced;
  });
}

/**
 * 渲染“患者提醒”文案。
 *
 * 三个口径务必分清：{minutes} 是**理论**分钟数（本档应禁多久），
 * {actual_minutes} 是被本地日界截断后**实际**生效的分钟数，{courses} 是疗程数
 * （= 理论分钟 ÷ 基础分钟，5/10/20 → 1/2/4）。
 * {action} / {punish} / {until} 是为了默认卡片模板新增的派生占位符，
 * 旧的 {user}{id}{reason}{courses}{minutes}{actual_minutes} 全部继续可用。
 * @param {Object} params 参数。
 * @param {string} params.template NOTICE_TEMPLATE 模板。
 * @param {number} params.userId 目标用户 ID。
 * @param {string} params.name 目标用户显示名（未转义）。
 * @param {string} params.reason 病因文字（通常取关键字）。
 * @param {number} params.courses 疗程数（理论分钟 ÷ 基础分钟）。
 * @param {number} params.minutes 理论禁言分钟数。
 * @param {number} [params.actualMinutes] 实际生效分钟数。
 * @param {boolean} [params.privileged] 目标是否管理员/群主（免禁言）。
 * @param {number} [params.untilTs] 解禁时刻的绝对 unix 秒。
 * @param {string} [params.tzName] 渲染 {until} 用的时区。
 * @returns {string} 可直接以 parse_mode=HTML 发送的文本。
 */
export function renderNotice({
  template,
  userId,
  name,
  reason,
  courses,
  minutes,
  actualMinutes,
  privileged = false,
  untilTs = 0,
  tzName = FALLBACK_TZ_NAME,
}) {
  const actual = actualMinutes === undefined ? minutes : actualMinutes;
  const until = Number.isFinite(Number(untilTs)) && Number(untilTs) > 0 ? formatClock(Number(untilTs), tzName) : '';

  // {action}：一句话说明这次做了什么；管理员场景明确“免住院”，避免看起来像漏了禁言。
  const action = privileged ? '已删除消息，本院职工免住院' : '已删除消息并强制住院';
  // {punish}：两行处方。管理员不禁言，所以不写“禁言”，而是记入病案 + 标注本应几个疗程。
  const punish = privileged
    ? `💊 <b>医嘱</b>: 记入病案，免予禁言\n⏱ <b>疗程</b>: 本应${courses}个疗程（${minutes}分钟）`
    : `💊 <b>医嘱</b>: 禁言${courses}个疗程\n⏱ <b>疗程</b>: ${minutes}分钟（${until} 自动出院）`;

  const values = {
    user: userMention(userId, name),
    id: String(Math.trunc(Number(userId)) || 0),
    reason: escapeHtml(reason),
    courses: String(courses),
    minutes: String(minutes),
    actual_minutes: String(actual),
    action,
    punish,
    until,
  };
  return fillTemplate(template, values);
}

/**
 * 把时长规则渲染成人类可读文本（状态页用）。
 * @param {number} baseMinutes 基础分钟数。
 * @param {number} maxMinutes 额外上限，0 表示不限。
 * @returns {string} 例如 "5分钟起每次翻倍(5/10/20/40…)，截到本地当日23:59:59"。
 */
export function muteRuleText(baseMinutes, maxMinutes) {
  const base = Number.isFinite(Number(baseMinutes)) && Number(baseMinutes) > 0 ? Number(baseMinutes) : 5;
  const series = [base, base * 2, base * 4, base * 8].join('/');
  const cap = Number.isFinite(Number(maxMinutes)) && Number(maxMinutes) > 0 ? `，单次上限${Number(maxMinutes)}分钟` : '，无上限';
  return `${base}分钟起每次翻倍(${series}…)，截到本地当日23:59:59${cap}`;
}
