/**
 * @file 环境变量归一化层。
 *
 * 设计原则：Worker 的 env 全是字符串（wrangler [vars] / secret），业务代码不应
 * 到处做 `=== 'true'` 或 `Number(...)`，因此这里一次性解析成强类型配置对象。
 * 同时保证 loadConfig 永不抛异常 —— 缺 BOT_TOKEN 时只返回空字符串，由调用方
 * 决定是否返回 500，避免整个 webhook 崩溃。
 */

import { DEFAULT_NOTICE_TEMPLATE } from './format.js';

/** 对外展示的版本号（状态页 / healthz 共用）。 */
export const VERSION = '1.0.0';

const DEFAULT_PATTERN = 'DNS泄[露漏]';
/** 默认 pattern 的「病因」显示文案：正则原文会给群里显示 `DNS泄[露漏]`，故单列人类可读值。 */
const DEFAULT_LABEL = 'DNS泄露';
const DEFAULT_FLAGS = 'i';
const DEFAULT_TZ = 'Asia/Shanghai';
const DEFAULT_LADDER_BASE = '5';
const DEFAULT_MUTE_MAX = '0';
const DEFAULT_PERM_TTL_SECONDS = '60';

/** 正则 flags 白名单：只放行无状态的 i/u/s，避免 g/y 带来的 lastIndex 副作用。 */
const ALLOWED_FLAGS = 'ius';
/** 正则源串长度上限，超长直接降级，防止 ReDoS 与误配。 */
const MAX_PATTERN_LENGTH = 256;
/** 阶梯分钟数上限，防止误配导致理论上的天文数字禁言时长。 */
const MAX_MUTE_MINUTES = 100000;

/**
 * @typedef {Object} KeywordMatcher
 * @property {string} source 原始正则源串（降级时仍是原文）。
 * @property {string} flags 归一化后的 flags。
 * @property {string} label 提醒文案里显示的“病因”文字。
 * @property {boolean} degraded true 表示正则不可用，已降级为字面量子串匹配。
 * @property {(text: string) => boolean} test 匹配函数。
 */

/**
 * @typedef {Object} BotConfig
 * @property {string} botToken Bot Token，可能为空字符串。
 * @property {string} version 版本号。
 * @property {KeywordMatcher} keyword 关键字匹配器。
 * @property {string} tzName IANA 时区名。
 * @property {number} baseMuteMinutes 第 1 次违规的基础禁言分钟数（之后翻倍）。
 * @property {number} muteMaxMinutes 单次额外上限，0 表示不限。
 * @property {number} permCacheTtlMs 权限检查缓存毫秒数，0 表示不缓存。
 * @property {boolean} watchEdits 是否处理 edited_message。
 * @property {string} noticeTemplate 提醒文案模板。
 * @property {string} webhookSecret 非空时校验 Telegram secret token。
 * @property {string} adminSecret ADMIN 的值：既用于 /admin/* 鉴权，也作为 /<值> 快捷注册路径。
 */

/**
 * 读取一个“空串视作缺省”的字符串变量。
 * @param {Record<string, unknown>} env Worker 环境对象。
 * @param {string} key 变量名。
 * @param {string} fallback 缺省值。
 * @returns {string} 去掉首尾空白后的值。
 */
function pick(env, key, fallback) {
  const raw = env === null || env === undefined ? undefined : env[key];
  if (raw === undefined || raw === null) return fallback;
  const value = String(raw).trim();
  return value === '' ? fallback : value;
}

/**
 * 读取一个允许为空字符串的变量（secret 类）。
 * @param {Record<string, unknown>} env Worker 环境对象。
 * @param {string} key 变量名。
 * @returns {string} 去掉首尾空白后的值，缺省为空串。
 */
function pickRaw(env, key) {
  const raw = env === null || env === undefined ? undefined : env[key];
  if (raw === undefined || raw === null) return '';
  return String(raw).trim();
}

/**
 * 解析布尔变量，只把明确的开启词当作 true。
 * @param {Record<string, unknown>} env Worker 环境对象。
 * @param {string} key 变量名。
 * @param {boolean} fallback 缺省值。
 * @returns {boolean} 解析结果。
 */
function pickBool(env, key, fallback) {
  const value = pick(env, key, '');
  if (value === '') return fallback;
  const lowered = value.toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(lowered)) return true;
  if (['false', '0', 'no', 'off'].includes(lowered)) return false;
  return fallback;
}

/**
 * 归一化正则 flags：先小写化，仅保留 i/u/s，去重保序。
 * @param {string} raw 原始 flags。
 * @returns {string} 归一化后的 flags，过滤后为空时回退默认值。
 */
export function normalizeFlags(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).toLowerCase();
  const kept = [];
  for (const ch of text) {
    if (ALLOWED_FLAGS.includes(ch) && !kept.includes(ch)) kept.push(ch);
  }
  return kept.length > 0 ? kept.join('') : DEFAULT_FLAGS;
}

/**
 * 编译关键字匹配器；正则非法或过长时降级为字面量子串包含匹配。
 * @param {string} pattern 正则源串（不含斜杠）。
 * @param {string} rawFlags 原始 flags。
 * @returns {KeywordMatcher} 匹配器。
 */
export function compileKeyword(pattern, rawFlags) {
  const source = String(pattern === undefined || pattern === null ? '' : pattern);
  const flags = normalizeFlags(rawFlags);
  const caseInsensitive = flags.includes('i');

  /** @type {string} */
  let degradedReason = '';
  if (source === '') {
    degradedReason = 'empty pattern';
  } else if (source.length > MAX_PATTERN_LENGTH) {
    degradedReason = `pattern too long (${source.length} > ${MAX_PATTERN_LENGTH})`;
  }

  /** @type {RegExp | null} */
  let regex = null;
  if (degradedReason === '') {
    try {
      regex = new RegExp(source, flags);
    } catch (err) {
      degradedReason = `invalid regex: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (regex === null) {
    // 降级路径：运维配错正则不应该让机器人彻底失效，改为“包含该字面量即命中”。
    const needle = caseInsensitive ? source.toLowerCase() : source;
    console.warn(`[config] keyword regex degraded (${degradedReason}); fallback to substring match`);
    return {
      source,
      flags,
      label: source,
      degraded: true,
      test: (text) => {
        if (needle === '') return false;
        const haystack = caseInsensitive ? String(text).toLowerCase() : String(text);
        return haystack.includes(needle);
      },
    };
  }

  return {
    source,
    flags,
    label: source,
    degraded: false,
    test: (text) => regex.test(String(text)),
  };
}

/**
 * 解析分钟数配置项。
 *
 * 禁言时长是“翻倍不封顶”，所以只需要一个基础值和一个可选上限，
 * 不再有旧的“逗号分隔阶梯数组”。非法值一律静默回落到默认值，
 * 运维配错不应该让机器人失效。
 * @param {string} raw 原始字符串。
 * @param {number} fallback 缺省值。
 * @param {number} [min] 允许的最小值，缺省 1（0 分钟禁言没有意义）。
 * @returns {number} 合法分钟数。
 */
export function parseMinutes(raw, fallback, min = 1) {
  const value = Number.parseInt(String(raw === undefined || raw === null ? '' : raw).trim(), 10);
  if (!Number.isFinite(value) || value < min || value > MAX_MUTE_MINUTES) return fallback;
  return value;
}

/**
 * 校验 IANA 时区；非法时回退默认时区，避免 Intl 在请求期抛 RangeError。
 * @param {string} candidate 候选时区名。
 * @returns {string} 可安全使用的时区名。
 */
export function safeTimeZone(candidate) {
  const value = String(candidate === undefined || candidate === null ? '' : candidate).trim();
  if (value === '') return DEFAULT_TZ;
  try {
    // 构造成功即代表运行时可识别该时区。
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return value;
  } catch (err) {
    console.warn(`[config] invalid TZ_NAME "${value}", fallback to ${DEFAULT_TZ}`);
    return DEFAULT_TZ;
  }
}

/**
 * 把 env 归一化为 BotConfig，永不抛异常。
 * @param {Record<string, unknown>} env Worker 环境对象。
 * @returns {BotConfig} 配置对象。
 */
export function loadConfig(env) {
  const pattern = pick(env, 'KEYWORD_PATTERN', DEFAULT_PATTERN);
  const keyword = compileKeyword(pattern, pick(env, 'KEYWORD_FLAGS', DEFAULT_FLAGS));
  // KEYWORD_LABEL 为空是合法状态（含义：显示正则原文），因此不能用 pick 的 fallback 语义。
  // 例外：pattern 仍是默认正则时，原文是 `DNS泄[露漏]` 不适合直接展示，改用默认 label。
  const labelOverride = pickRaw(env, 'KEYWORD_LABEL');
  const fallbackLabel = pattern === DEFAULT_PATTERN ? DEFAULT_LABEL : pattern;
  keyword.label = labelOverride === '' ? fallbackLabel : labelOverride;

  const ttlSeconds = Number.parseInt(pick(env, 'PERM_CACHE_TTL', DEFAULT_PERM_TTL_SECONDS), 10);
  const ttlSafe = Number.isFinite(ttlSeconds) && ttlSeconds >= 0 ? ttlSeconds : Number(DEFAULT_PERM_TTL_SECONDS);

  return {
    // 严格只认 BOT_TOKEN：不做 bot_token 兜底，避免拼错的变量名被静默掩盖。
    botToken: pickRaw(env, 'BOT_TOKEN'),
    version: VERSION,
    keyword,
    tzName: safeTimeZone(pick(env, 'TZ_NAME', DEFAULT_TZ)),
    // 时长规则：base * 2^(count-1)，不封顶；实际上限由“本地当日 23:59:59”兜住。
    baseMuteMinutes: parseMinutes(pick(env, 'BASE_MUTE_MINUTES', DEFAULT_LADDER_BASE), Number(DEFAULT_LADDER_BASE), 1),
    muteMaxMinutes: parseMinutes(pick(env, 'MUTE_MAX_MINUTES', DEFAULT_MUTE_MAX), Number(DEFAULT_MUTE_MAX), 0),
    permCacheTtlMs: ttlSafe * 1000,
    watchEdits: pickBool(env, 'WATCH_EDITS', false),
    noticeTemplate: pick(env, 'NOTICE_TEMPLATE', DEFAULT_NOTICE_TEMPLATE),
    webhookSecret: pickRaw(env, 'WEBHOOK_SECRET'),
    // ADMIN 兼作两用：/admin/* 的密钥，以及 /<ADMIN> 这个浏览器快捷注册入口的路径。
    adminSecret: pickRaw(env, 'ADMIN'),
  };
}
