/**
 * @file Webhook 注册：payload 构造、浏览器快捷注册流程、结果页渲染。
 *
 * 为什么要快捷注册路由：运维在手机上拿到 Bot Token 后，希望能直接在浏览器敲
 * 一个私密路径就完成 setWebhook，不必开终端 curl。该路径**等于 ADMIN 的值**，
 * 也就是说它本身就是一个密码 —— 因此页面里绝不回显 ADMIN 或 BOT_TOKEN。
 */

import { escapeHtml } from './format.js';
import { call } from './telegram.js';

/** 显式声明要接收的 update 类型，避免被塞一堆无关回调。 */
export const ALLOWED_UPDATES = ['message', 'edited_message', 'my_chat_member', 'callback_query'];

/**
 * 已被 Worker 自身占用的单段路径。
 *
 * ADMIN 若取这些值，快捷注册就会遮蔽 healthz / webhook 等既有路由，
 * 所以直接拒绝把它们当入口（并在文档里提示别这么配）。
 */
const RESERVED_TARGETS = new Set(['admin', 'healthz', 'webhook', 'tg']);

/** 结果页样式（内联，避免额外静态资源）。 */
const PAGE_STYLE =
  'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0f1115;' +
  'color:#e6e6e6;margin:0;padding:40px 20px}main{max-width:600px;margin:0 auto}h1{font-size:20px;margin:0 0 4px}' +
  'p.sub{margin:0 0 20px;color:#8b93a1;font-size:13px}table{border-collapse:collapse;width:100%;font-size:14px}' +
  'th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #23262d;vertical-align:top}th{width:120px;' +
  'color:#8b93a1;font-weight:500}.ok{color:#3ddc84}.bad{color:#ff6b6b}code{background:#1a1d23;padding:2px 6px;' +
  'border-radius:4px;word-break:break-all}pre{margin:0;white-space:pre-wrap;word-break:break-word;color:#ffb4b4}' +
  'footer{margin-top:20px;font-size:12px;color:#6b7280}';

/**
 * 从请求路径中取出可能的快捷注册口令。
 *
 * 只接受单段路径（`/xxx`），根路径、多段路径一律返回 null，保证不会把
 * `/admin/me`、`/webhook/` 之类既有路由误判成注册入口。
 * @param {string} pathname URL 的 pathname（未做小写化，口令区分大小写）。
 * @returns {string | null} 去掉首尾斜杠后的口令，或 null。
 */
export function quickRegisterTarget(pathname) {
  const raw = String(pathname === undefined || pathname === null ? '' : pathname);
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch (err) {
    // 非法百分号编码就按原样比较，不要因为怪路径抛异常。
    decoded = raw;
  }
  const trimmed = decoded.replace(/^\/+/, '').replace(/\/+$/, '');
  if (trimmed === '' || trimmed.includes('/')) return null;
  return trimmed;
}

/**
 * 判断口令是否与 Worker 既有路由冲突。
 * @param {string} value 口令。
 * @returns {boolean} true 表示不可作为快捷注册入口。
 */
export function isReservedTarget(value) {
  return RESERVED_TARGETS.has(String(value).toLowerCase());
}

/**
 * 构造 setWebhook 的请求体（`/admin/set` 与快捷注册共用，避免两处逻辑漂移）。
 * @param {{webhookSecret: string}} cfg 配置。
 * @param {string} target webhook 地址。
 * @param {boolean} [dropPending] 是否丢弃待处理更新。
 * @returns {Record<string, unknown>} 请求体。
 */
export function buildSetWebhookPayload(cfg, target, dropPending = false) {
  /** @type {Record<string, unknown>} */
  const payload = { url: target, allowed_updates: ALLOWED_UPDATES };
  if (cfg.webhookSecret !== '') payload.secret_token = cfg.webhookSecret;
  if (dropPending) payload.drop_pending_updates = true;
  return payload;
}

/**
 * @typedef {Object} RegisterState
 * @property {boolean} ok 是否注册成功。
 * @property {number} code 建议的 HTTP 状态码。
 * @property {string} target 注册的 webhook 地址。
 * @property {Record<string, any> | null} info getWebhookInfo 的返回值（尽力获取）。
 * @property {string} errorText 失败原因（Telegram 原文或本地校验说明）。
 */

/**
 * 注册 webhook 并顺带取一次 getWebhookInfo 做回显。
 *
 * 两步都各自 try/catch：setWebhook 成功但 getWebhookInfo 失败时，注册结果仍然
 * 是成功的，不能因为“回显拿不到”就报失败；反之 setWebhook 失败后不再查询，
 * 避免第二个错误掩盖真正原因。
 * @param {{botToken: string, webhookSecret: string}} cfg 配置。
 * @param {string} target webhook 地址。
 * @param {boolean} [dropPending] 是否丢弃待处理更新。
 * @returns {Promise<RegisterState>} 注册状态。
 */
export async function registerWebhook(cfg, target, dropPending = false) {
  if (!/^https:\/\//i.test(target)) {
    return { ok: false, code: 400, target, info: null, errorText: '注册地址必须以 https:// 开头（Telegram 只接受 HTTPS 回调）' };
  }

  try {
    await call(cfg.botToken, 'setWebhook', buildSetWebhookPayload(cfg, target, dropPending));
  } catch (err) {
    const errorText = err instanceof Error ? err.message : String(err);
    console.error(`[webhook-setup] setWebhook failed: ${errorText}`);
    return { ok: false, code: 500, target, info: null, errorText };
  }

  /** @type {Record<string, any> | null} */
  let info = null;
  try {
    info = await call(cfg.botToken, 'getWebhookInfo', {});
  } catch (err) {
    console.warn(`[webhook-setup] getWebhookInfo failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { ok: true, code: 200, target, info, errorText: '' };
}

/**
 * 渲染浏览器结果页。
 *
 * 所有插值都过 escapeHtml（Telegram 的 description 是外部字符串），
 * 页面上只出现 webhook 地址与 Telegram 回显，绝不出现 ADMIN / BOT_TOKEN。
 * @param {RegisterState} state 注册状态。
 * @returns {string} 完整 HTML 文档。
 */
export function renderRegisterPage(state) {
  const rows = [
    ['结果', state.ok ? '<span class="ok">注册成功</span>' : '<span class="bad">注册失败</span>'],
    ['Webhook', state.target === '' ? '—' : `<code>${escapeHtml(state.target)}</code>`],
  ];
  if (state.ok && state.info !== null) {
    const pending = Number(state.info.pending_update_count);
    rows.push(['待处理更新', String(Number.isFinite(pending) ? pending : 0)]);
    const lastError = state.info.last_error_message;
    rows.push(['最近错误', typeof lastError === 'string' && lastError !== '' ? `<span class="bad">${escapeHtml(lastError)}</span>` : '无']);
    if (typeof state.info.url === 'string' && state.info.url !== '') {
      rows.push(['已生效地址', `<code>${escapeHtml(state.info.url)}</code>`]);
    }
  }
  if (state.errorText !== '') rows.push(['原因', `<pre>${escapeHtml(state.errorText)}</pre>`]);

  const body = rows.map(([key, value]) => `<tr><th>${escapeHtml(key)}</th><td>${value}</td></tr>`).join('\n');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TGDNSKiller · Webhook 注册</title>
<style>${PAGE_STYLE}</style></head><body><main>
<h1>Webhook 注册</h1>
<p class="sub">访问本页即触发一次 setWebhook；请勿分享此地址。</p>
<table>${body}</table>
<footer>复核：<code>/admin/info</code> · 存活探针：<code>/healthz</code></footer>
</main></body></html>`;
}
