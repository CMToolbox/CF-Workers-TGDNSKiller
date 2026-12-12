/**
 * @file 时间相关纯函数：时区分日、当日截止时刻、翻倍阶梯时长、疗程序号。
 *
 * 全部不碰 IO、不读 env，方便单测直接传参验证。
 */

/** 默认基础禁言分钟数（第 1 次违规的时长）。 */
const DEFAULT_BASE_MUTE_MINUTES = 5;

/** 指数上限：2^20 已经足够大，超过就饱和，避免 count 极大时溢出成 Infinity。 */
const MAX_EXPONENT = 20;

/** 时区兜底值：Intl 抛错时用它，保证分日逻辑永远不会中断。 */
const FALLBACK_TZ_NAME = 'Asia/Shanghai';

/** @type {Map<string, Intl.DateTimeFormat>} 日期 formatter 缓存。 */
const dayFormatterCache = new Map();

/** @type {Map<string, Intl.DateTimeFormat>} 墙钟时间 formatter 缓存。 */
const wallClockFormatterCache = new Map();

/**
 * 取（并缓存）日期 formatter。
 *
 * 非法时区不能让整条 webhook 崩掉（config 已校验过，这里是最后一道兜底），
 * 回退默认时区并缓存到原名下，避免每次调用都重新抛一次异常。
 * @param {string} tzName IANA 时区名。
 * @returns {Intl.DateTimeFormat} formatter。
 */
function getDayFormatter(tzName) {
  const cached = dayFormatterCache.get(tzName);
  if (cached !== undefined) return cached;

  const options = { year: 'numeric', month: '2-digit', day: '2-digit' };
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-US', { ...options, timeZone: tzName });
  } catch (err) {
    console.warn(`[time] invalid time zone "${tzName}", fallback to ${FALLBACK_TZ_NAME}`);
    formatter = new Intl.DateTimeFormat('en-US', { ...options, timeZone: FALLBACK_TZ_NAME });
  }
  dayFormatterCache.set(tzName, formatter);
  return formatter;
}

/**
 * 取（并缓存）带时分秒的墙钟 formatter，用于反解时区偏移。
 * @param {string} tzName IANA 时区名。
 * @returns {Intl.DateTimeFormat} formatter。
 */
function getWallClockFormatter(tzName) {
  const cached = wallClockFormatterCache.get(tzName);
  if (cached !== undefined) return cached;

  const options = {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  };
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-US', { ...options, timeZone: tzName });
  } catch (err) {
    formatter = new Intl.DateTimeFormat('en-US', { ...options, timeZone: FALLBACK_TZ_NAME });
  }
  wallClockFormatterCache.set(tzName, formatter);
  return formatter;
}

/**
 * 把 Date / 毫秒数归一化为毫秒。
 * @param {Date | number | string} date 时间。
 * @returns {number} 毫秒时间戳。
 */
function toMillis(date) {
  if (date instanceof Date) return date.getTime();
  if (typeof date === 'number') return date;
  return new Date(date).getTime();
}

/**
 * 计算某时刻在指定时区下的本地日期 YYYY-MM-DD。
 *
 * 用 formatToParts 而不是字符串切割，是因为不同 locale/时区的输出格式不一致，
 * 只有 parts 的 type 才是稳定契约。
 * @param {Date} date 目标时刻。
 * @param {string} tzName IANA 时区名。
 * @returns {string} 形如 2025-04-01 的日期键。
 */
export function dayKey(date, tzName) {
  const parts = getDayFormatter(tzName).formatToParts(date instanceof Date ? date : new Date(date));
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return `${year}-${month}-${day}`;
}

/**
 * 反解某时刻在指定时区的 UTC 偏移（秒）。
 *
 * 思路：把“该时区的墙钟读数”当成 UTC 去构造时间戳，与真实 UTC 时间戳相减，
 * 差值即时区偏移。比手工维护时区表可靠，且跟随运行时的 tzdata。
 * @param {number} ms 毫秒时间戳。
 * @param {string} tzName IANA 时区名。
 * @returns {number} 偏移秒数（东八区为 28800）。
 */
function tzOffsetSeconds(ms, tzName) {
  const parts = getWallClockFormatter(tzName).formatToParts(new Date(ms));
  /** @type {Record<string, string>} */
  const fields = {};
  for (const part of parts) {
    if (part.type !== 'literal') fields[part.type] = part.value;
  }
  const wallUtcMs = Date.UTC(
    Number(fields.year),
    Number(fields.month) - 1,
    Number(fields.day),
    Number(fields.hour) % 24,
    Number(fields.minute),
    Number(fields.second),
  );
  return Math.round(wallUtcMs / 1000 - Math.floor(ms / 1000));
}

/**
 * 计算某时刻在指定时区下的“本地当天 23:59:59”对应的 unix 秒。
 *
 * 用作禁言时长的硬上限：禁言绝不跨越本地日期边界，否则会出现“禁言还在、
 * 次日计数已清零”的矛盾。
 * @param {Date | number} date 目标时刻。
 * @param {string} tzName IANA 时区名。
 * @returns {number} 本地当日最后一秒的 unix 秒。
 */
export function dayEndSeconds(date, tzName) {
  const ms = toMillis(date);
  const [year, month, day] = dayKey(new Date(ms), tzName).split('-').map((value) => Number(value));
  const wallEndSeconds = Date.UTC(year, month - 1, day, 23, 59, 59) / 1000;

  // 两轮不动点迭代：先用“当前时刻”的偏移估算，再用估算点重算一次，
  // 这样在有夏令时切换的时区也不会算错边界。
  const firstGuess = wallEndSeconds - tzOffsetSeconds(ms, tzName);
  const secondGuess = wallEndSeconds - tzOffsetSeconds(firstGuess * 1000, tzName);
  return Math.floor(wallEndSeconds - tzOffsetSeconds(secondGuess * 1000, tzName));
}

/**
 * 当前时刻的 unix 秒。
 * @param {Date} [date] 目标时刻，缺省为当前时间。
 * @returns {number} unix 秒（向下取整）。
 */
export function unixSeconds(date) {
  return Math.floor((date === undefined ? Date.now() : toMillis(date)) / 1000);
}

/**
 * 计算第 count 次违规的理论禁言分钟数（翻倍，不封顶）。
 *
 * 5 / 10 / 20 / 40 / 80 / 160 …；指数封在 20 以内纯粹是防溢出，
 * 实际业务里当日违规次数远达不到这个量级。
 * @param {number} count 当日累计违规次数（从 1 开始）。
 * @param {number} [baseMinutes] 基础分钟数，缺省 5。
 * @param {number} [maxMinutes] 额外的单次上限，0 或负数表示不限。
 * @returns {number} 理论禁言分钟数。
 */
export function getTierMinutes(count, baseMinutes = DEFAULT_BASE_MUTE_MINUTES, maxMinutes = 0) {
  const base = Number(baseMinutes);
  const safeBase = Number.isFinite(base) && base > 0 ? Math.floor(base) : DEFAULT_BASE_MUTE_MINUTES;

  const numericCount = Number(count);
  const normalizedCount = Number.isFinite(numericCount) ? Math.floor(numericCount) : 1;
  const exponent = Math.min(Math.max(normalizedCount, 1) - 1, MAX_EXPONENT);

  const tier = safeBase * 2 ** exponent;
  const cap = Number(maxMinutes);
  return Number.isFinite(cap) && cap > 0 ? Math.min(tier, Math.floor(cap)) : tier;
}

/**
 * 疗程数 = 当日违规序号（幽默口径，与时长、与截断都无关）。
 * @param {number} count 当日累计违规次数。
 * @returns {number} 疗程数，至少 1。
 */
export function coursesForCount(count) {
  const numericCount = Math.floor(Number(count));
  return Math.max(1, Number.isFinite(numericCount) ? numericCount : 1);
}
