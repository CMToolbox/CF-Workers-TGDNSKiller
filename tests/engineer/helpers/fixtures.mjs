/**
 * @file 测试公共夹具：环境组装、update 构造、worker 调用helper。
 *
 * 被 moderation、index、admin 三个测试文件共用，避免各写一套 update 字面量。
 */

import { loadConfig } from '../../../src/config.js';
import worker from '../../../src/index.js';
import { createFakeDb, createTelegramStub } from './harness.mjs';

/** 测试用普通群成员 ID（对应提醒文案里的 100000001）。 */
export const OWNER_ID = 100000001;
/** 默认群 ID。 */
export const GROUP_CHAT_ID = -1001234567890;
/** 会真正改变群状态的三个 API。 */
export const ACTION_METHODS = ['deleteMessage', 'restrictChatMember', 'sendMessage'];
/** worker 对外地址。 */
export const BASE_URL = 'https://worker.example.com';
/** 测试用管理密钥。 */
export const ADMIN_VALUE = 's3cret';

/**
 * 组装一次 moderation 测试所需上下文。
 * @param {Object} [options] 选项。
 * @param {Record<string, any>} [options.stubOptions] Telegram stub 行为开关。
 * @param {Record<string, unknown>} [options.envOverrides] env 覆盖值。
 * @param {Record<string, any>} [options.dbOptions] 伪 D1 选项。
 * @returns {{stub: any, env: any, cfg: any}} 上下文。
 */
export function makeCtx(options = {}) {
  const stub = createTelegramStub(options.stubOptions ?? {});
  const env = {
    DB: createFakeDb(options.dbOptions ?? {}),
    // 每个用例用独立 token，隔离 telegram.js 的 getMe 缓存。
    BOT_TOKEN: `TOKEN:${Math.random().toString(36).slice(2)}`,
    PERM_CACHE_TTL: '0',
    ...(options.envOverrides ?? {}),
  };
  return { stub, env, cfg: loadConfig(env) };
}

/**
 * 构造一条群消息 update。
 * @param {number} updateId update_id。
 * @param {string | null} text 正文；null 表示不带 text 字段。
 * @param {Record<string, any>} [overrides] message 字段覆盖。
 * @returns {Record<string, any>} update 对象。
 */
export function messageUpdate(updateId, text, overrides = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: 1000 + updateId,
      from: { id: OWNER_ID, is_bot: false, first_name: 'Alice', last_name: 'Wu' },
      chat: { id: GROUP_CHAT_ID, type: 'supergroup', title: 'test' },
      date: 1700000000,
      ...(text === null ? {} : { text }),
      ...overrides,
    },
  };
}

/**
 * 只看会改变群状态的调用序列，忽略 getMe / getChatMember 这类查询。
 * @param {any} stub Telegram stub。
 * @returns {string[]} 方法名序列。
 */
export function actionMethods(stub) {
  return stub.calls.map((c) => c.method).filter((m) => ACTION_METHODS.includes(m));
}

/**
 * 构造请求并调用 worker.fetch。
 * @param {string} path 路径（可含查询串）。
 * @param {Record<string, unknown>} env 环境。
 * @param {RequestInit} [init] 请求参数。
 * @returns {Promise<Response>} 响应。
 */
export function callWorker(path, env, init = {}) {
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
  return worker.fetch(new Request(BASE_URL + path, init), env, ctx);
}

/**
 * 带管理密钥的请求。
 * @param {string} path 路径。
 * @param {Record<string, unknown>} env 环境。
 * @param {RequestInit} [init] 请求参数。
 * @returns {Promise<Response>} 响应。
 */
export function callAdmin(path, env, init = {}) {
  return callWorker(path, env, { ...init, headers: { 'X-Admin-Secret': ADMIN_VALUE, ...(init.headers ?? {}) } });
}

/** 默认病因文案（默认模板里 {reason} 取 KEYWORD_PATTERN 原文）。 */
export const DEFAULT_REASON = 'DNS泄露';

/**
 * 普通成员命中的期望文案（与 format.js 的默认模板逐字对应）。
 *
 * 集中在这里，避免十几个用例手写多行 emoji 字符串导致相互抄错。
 * @param {Object} p 参数。
 * @param {number} p.courses 当日序号（疗程数）。
 * @param {number} p.minutes 理论禁言分钟数。
 * @param {string} p.until 解禁时刻 HH:MM。
 * @param {string} [p.name] 显示名。
 * @param {number} [p.id] 用户 ID。
 * @param {string} [p.reason] 病因文案。
 * @returns {string} 期望的 HTML 文案。
 */
export function noticeNormal({ courses, minutes, until, name = 'Alice Wu', id = OWNER_ID, reason = DEFAULT_REASON }) {
  return (
    `👤 <b>患者</b>: <a href="tg://user?id=${id}">${name}</a>(<code>${id}</code>)\n` +
    `📋 <b>确诊</b>: 急性 <b>${reason}</b> 综合征\n` +
    `💊 <b>医嘱</b>: 禁言${courses}个疗程\n` +
    `⏱ <b>疗程</b>: ${minutes}分钟（${until} 自动出院）`
  );
}

/**
 * 管理员/群主命中的期望文案：不写“禁言”，改为记入病案 + 标注本应几个疗程。
 * @param {Object} p 参数。
 * @param {number} p.courses 疗程数（理论分钟 ÷ 基础分钟）。
 * @param {number} [p.minutes] 理论分钟数，缺省按 courses*5 推算。
 * @param {string} [p.name] 显示名。
 * @param {number} [p.id] 用户 ID。
 * @param {string} [p.reason] 诊断里的病因文案。
 * @returns {string} 期望的 HTML 文案。
 */
export function noticeAdmin({ courses, minutes = courses * 5, name = 'Alice Wu', id = OWNER_ID, reason = DEFAULT_REASON }) {
  return (
    `👤 <b>患者</b>: <a href="tg://user?id=${id}">${name}</a>(<code>${id}</code>)\n` +
    `📋 <b>确诊</b>: 急性 <b>${reason}</b> 综合征\n` +
    `💊 <b>医嘱</b>: 记入病案，免予禁言\n` +
    `⏱ <b>疗程</b>: 本应${courses}个疗程（${minutes}分钟）`
  );
}

/** 测试常用冻结时刻：上海时间 2025-04-03（周四）10:00。 */
export const THURSDAY_10AM_MS = Date.parse('2025-04-03T02:00:00Z');
