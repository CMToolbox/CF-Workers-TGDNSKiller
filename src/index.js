/**
 * @file Worker 入口：HTTP 路由 + update 分发。
 *
 *   POST / 、/webhook 、/tg   -> Telegram webhook
 *   GET  /                    -> 极简状态页（不泄漏 token）
 *   GET  /healthz             -> 存活探针
 *   *    /admin/*             -> 运维接口（需要 ADMIN）
 *   GET  /<ADMIN 的值>        -> 浏览器里一键注册 webhook
 */

import { loadConfig } from './config.js';
import { getDailyStats, getDaySummary, resetUser } from './db.js';
import { handleUpdate } from './moderation.js';
import { renderStatusPage } from './statuspage.js';
import { call } from './telegram.js';
import { dayKey } from './time.js';
import {
  buildSetWebhookPayload,
  isReservedTarget,
  quickRegisterTarget,
  registerWebhook,
  renderRegisterPage,
} from './webhooksetup.js';

/** 接受 webhook 的路径集合。 */
const WEBHOOK_PATHS = new Set(['/', '/webhook', '/tg']);
/** JSON 响应头。 */
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

/**
 * 构造 JSON 响应。
 * @param {unknown} data 响应体。
 * @param {number} [status] HTTP 状态码。
 * @returns {Response} 响应对象。
 */
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

/**
 * 构造 HTML 响应。
 * @param {string} body 页面内容。
 * @param {number} [status] HTTP 状态码。
 * @returns {Response} 响应对象。
 */
function html(body, status = 200) {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

/**
 * 归一化路径：去尾斜杠、转小写，让 /webhook/ 与 /webhook 等价。
 * @param {string} pathname URL 路径。
 * @returns {string} 归一化后的路径。
 */
function normalizePath(pathname) {
  const lowered = String(pathname === null || pathname === undefined ? '/' : pathname).toLowerCase();
  if (lowered === '') return '/';
  return lowered.length > 1 ? lowered.replace(/\/+$/, '') : lowered;
}

/**
 * 解析必填整数查询参数。
 * @param {URL} url 请求 URL。
 * @param {string} key 参数名。
 * @returns {number | null} 整数或 null。
 */
function requireIntParam(url, key) {
  const raw = url.searchParams.get(key);
  if (raw === null || raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.trunc(value) : null;
}

/**
 * 解析布尔查询参数：存在即 true，除非显式写 0/false/no/off。
 * @param {URL} url 请求 URL。
 * @param {string} key 参数名。
 * @returns {boolean} 布尔值。
 */
function flagParam(url, key) {
  const raw = url.searchParams.get(key);
  if (raw === null) return false;
  return !['0', 'false', 'no', 'off'].includes(raw.trim().toLowerCase());
}

/**
 * 浏览器快捷注册：访问 /<ADMIN> 即完成 setWebhook，返回 HTML 结果页。
 *
 * 路径本身就是密码，所以页面只回显 webhook 地址与 Telegram 的返回，
 * 永远不回显 ADMIN 或 BOT_TOKEN。
 * @param {Request} request 请求。
 * @param {URL} url 请求 URL。
 * @param {import('./config.js').BotConfig} cfg 配置。
 * @returns {Promise<Response>} HTML 响应。
 */
async function handleQuickRegister(request, url, cfg) {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return html(renderRegisterPage({ ok: false, code: 405, target: '', info: null, errorText: '只支持 GET / POST' }), 405);
  }
  if (cfg.botToken === '') {
    const state = { ok: false, code: 500, target: '', info: null, errorText: 'BOT_TOKEN 未配置，无法调用 setWebhook' };
    return html(renderRegisterPage(state), 500);
  }

  // 默认把当前请求的 origin 注册为 webhook，可用 ?url= 覆盖。
  const target = url.searchParams.get('url') ?? `${url.origin}/`;
  const state = await registerWebhook(cfg, target, flagParam(url, 'drop_pending_updates'));
  console.log(`[quick-register] ${state.ok ? 'ok' : 'failed'} target=${target}`);
  return html(renderRegisterPage(state), state.code);
}

/**
 * webhook 主处理：鉴权 → 解析 → 分发。除 token 缺失/签名不符外恒返回 200。
 * @param {Request} request 请求。
 * @param {Record<string, unknown>} env Worker 环境。
 * @returns {Promise<Response>} 响应。
 */
async function handleWebhook(request, env) {
  const cfg = loadConfig(env);
  if (cfg.botToken === '') return json({ ok: false, error: 'missing BOT_TOKEN' }, 500);

  if (cfg.webhookSecret !== '') {
    const provided = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
    if (provided === null || provided !== cfg.webhookSecret) return json({ ok: false, error: 'forbidden' }, 403);
  }

  let update = null;
  try {
    update = await request.json();
  } catch (err) {
    // 非法 JSON 重试也没意义，直接 200 掉，避免 Telegram 反复重投。
    console.warn('[webhook] invalid JSON body');
    return json({ ok: true, skipped: 'invalid_json' });
  }

  await handleUpdate(update, env, cfg);
  return json({ ok: true });
}

/**
 * /admin/* 路由（JSON 接口，服务于脚本化运维）。
 * @param {Request} request 请求。
 * @param {Record<string, unknown>} env Worker 环境。
 * @param {URL} url 请求 URL。
 * @param {string} path 归一化路径。
 * @returns {Promise<Response>} JSON 响应。
 */
async function handleAdmin(request, env, url, path) {
  const cfg = loadConfig(env);
  // 未配置 ADMIN 时整个 /admin 视为不存在，避免默认暴露运维面。
  if (cfg.adminSecret === '') return json({ ok: false, error: 'not_found' }, 404);

  const provided = request.headers.get('X-Admin-Secret') ?? url.searchParams.get('secret') ?? '';
  if (provided !== cfg.adminSecret) return json({ ok: false, error: 'unauthorized' }, 401);

  const action = path.replace(/^\/admin\/?/, '');
  const needsToken = action === 'me' || action === 'info' || action === 'set' || action === 'del';
  if (needsToken && cfg.botToken === '') return json({ ok: false, error: 'missing BOT_TOKEN' }, 500);

  try {
    switch (action) {
      case 'me':
        return json({ ok: true, result: await call(cfg.botToken, 'getMe', {}) });
      case 'info':
        return json({ ok: true, result: await call(cfg.botToken, 'getWebhookInfo', {}) });
      case 'set': {
        // 默认用当前请求的 origin 作为 webhook 地址，可用 ?url= 显式覆盖。
        const target = url.searchParams.get('url') ?? `${url.origin}/`;
        if (!/^https:\/\//i.test(target)) return json({ ok: false, error: 'webhook url must be https' }, 400);
        const payload = buildSetWebhookPayload(cfg, target, flagParam(url, 'drop_pending_updates'));
        return json({ ok: true, url: target, result: await call(cfg.botToken, 'setWebhook', payload) });
      }
      case 'del': {
        const payload = { drop_pending_updates: flagParam(url, 'drop_pending_updates') };
        return json({ ok: true, result: await call(cfg.botToken, 'deleteWebhook', payload) });
      }
      case 'stats': {
        const chatId = requireIntParam(url, 'chat_id');
        if (chatId === null) return json({ ok: false, error: 'chat_id required' }, 400);
        const day = url.searchParams.get('day') ?? dayKey(new Date(), cfg.tzName);
        const [items, summary] = await Promise.all([
          getDailyStats(env.DB, chatId, day, 20),
          getDaySummary(env.DB, chatId, day),
        ]);
        return json({ ok: true, chat_id: chatId, day, total: summary.total, users: summary.users, items });
      }
      case 'reset': {
        const chatId = requireIntParam(url, 'chat_id');
        const userId = requireIntParam(url, 'user_id');
        if (chatId === null || userId === null) {
          return json({ ok: false, error: 'chat_id and user_id required' }, 400);
        }
        const day = url.searchParams.get('day') ?? '';
        const deleted = await resetUser(env.DB, chatId, userId, day);
        return json({ ok: true, chat_id: chatId, user_id: userId, day: day === '' ? 'all' : day, deleted });
      }
      default:
        return json({ ok: false, error: 'unknown_admin_action', action }, 404);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[admin] ${action} failed: ${message}`);
    return json({ ok: false, error: message }, 502);
  }
}

export default {
  /**
   * Worker 请求入口。
   * @param {Request} request 请求。
   * @param {Record<string, unknown>} env Worker 环境（含 DB 绑定与 vars）。
   * @param {ExecutionContext} ctx 执行上下文（当前无延后任务，保留参数位）。
   * @returns {Promise<Response>} 响应。
   */
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = normalizePath(url.pathname);

    try {
      // 快捷注册优先判断：口令区分大小写，且必须与既有路由名不冲突。
      const target = quickRegisterTarget(url.pathname);
      if (target !== null && !isReservedTarget(target)) {
        const cfg = loadConfig(env);
        if (cfg.adminSecret !== '' && target === cfg.adminSecret) return await handleQuickRegister(request, url, cfg);
      }

      if (path === '/healthz') return json({ ok: true, ts: Math.floor(Date.now() / 1000) });
      if (path === '/admin' || path.startsWith('/admin/')) return await handleAdmin(request, env, url, path);

      if (WEBHOOK_PATHS.has(path)) {
        if (request.method === 'POST') return await handleWebhook(request, env);
        if (path === '/') return html(await renderStatusPage(env));
        return json({ ok: false, error: 'method_not_allowed' }, 405);
      }
      return json({ ok: false, error: 'not_found' }, 404);
    } catch (err) {
      console.error('[worker] unhandled error', err instanceof Error ? err.stack : String(err));
      return json({ ok: false, error: 'internal_error' }, 500);
    }
  },
};
