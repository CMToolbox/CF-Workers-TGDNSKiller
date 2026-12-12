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
