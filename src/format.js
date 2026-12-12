/**
 * @file 文本渲染：HTML 转义、显示名推导、患者提醒文案渲染、时长规则文案。
 *
 * 约定：模板本身是运维可控的（可以写 HTML），而模板里被替换进去的“数据”
 * 一律经过 HTML 转义，避免用户昵称里的 <>& 把消息打崩（Telegram 会直接
 * 返回 "can't parse entities" 导致提醒发不出去）。
 */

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
 * 转义 HTML 敏感字符。
 * @param {unknown} value 任意值。
 * @returns {string} 转义后的字符串。
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ENTITIES[ch]);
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
 * {minutes} 是理论分钟数（本档应禁多久），{actual_minutes} 是实际生效分钟数
 * （被本地日界截断后可能更短），{courses} 是当日违规序号。三者口径不同，
 * 特意拆开以免运维在自定义模板里混用。
 * @param {Object} params 参数。
 * @param {string} params.template NOTICE_TEMPLATE 模板。
 * @param {number} params.userId 目标用户 ID。
 * @param {string} params.name 目标用户显示名（未转义）。
 * @param {string} params.reason 病因文字（通常取关键字）。
 * @param {number} params.courses 疗程数（= 当日违规序号）。
 * @param {number} params.minutes 理论禁言分钟数。
 * @param {number} [params.actualMinutes] 实际生效分钟数。
 * @returns {string} 可直接以 parse_mode=HTML 发送的文本。
 */
export function renderNotice({ template, userId, name, reason, courses, minutes, actualMinutes }) {
  const actual = actualMinutes === undefined ? minutes : actualMinutes;
  const values = {
    user: userMention(userId, name),
    id: String(Math.trunc(Number(userId)) || 0),
    reason: escapeHtml(reason),
    courses: String(courses),
    minutes: String(minutes),
    actual_minutes: String(actual),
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
