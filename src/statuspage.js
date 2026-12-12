/**
 * @file 状态页：GET / 返回的极简运维看板。
 *
 * 独立成模块有两个原因：一是 index.js 需要守住“单文件 ≤250 行”，二是这张页面
 * 只做展示、不参与业务，单独放便于审计“到底暴露了哪些信息”。
 * 硬规则：**只显示“已配置/未配置”，永不回显 BOT_TOKEN、ADMIN、WEBHOOK_SECRET 的值**。
 */

import { VERSION, loadConfig } from './config.js';
import { pingDatabase } from './db.js';
import { escapeHtml, muteRuleText } from './format.js';
import { dayKey } from './time.js';

/** 页面样式（内联，避免额外静态资源与额外的请求）。 */
const PAGE_STYLE =
  'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0f1115;' +
  'color:#e6e6e6;margin:0;padding:40px 20px}main{max-width:560px;margin:0 auto}h1{font-size:20px;margin:0 0 4px}' +
  'p.sub{margin:0 0 20px;color:#8b93a1;font-size:13px}table{border-collapse:collapse;width:100%;font-size:14px}' +
  'th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #23262d;vertical-align:top}th{width:110px;' +
  'color:#8b93a1;font-weight:500}.ok{color:#3ddc84}.bad{color:#ff6b6b}code{background:#1a1d23;padding:2px 6px;' +
  'border-radius:4px}footer{margin-top:20px;font-size:12px;color:#6b7280}';

/**
 * 渲染状态页 HTML。
 * @param {Record<string, unknown>} env Worker 环境（读 env.DB 做 D1 探活）。
 * @returns {Promise<string>} 完整 HTML 文档。
 */
export async function renderStatusPage(env) {
  const cfg = loadConfig(env);
  const dbReady = await pingDatabase(env === null || env === undefined ? undefined : env.DB);
  const keywordText = cfg.keyword.degraded
    ? `${cfg.keyword.source}（正则不可用，已降级为包含匹配）`
    : `/${cfg.keyword.source}/${cfg.keyword.flags}`;

  const rows = [
    ['状态', '<span class="ok">在线</span>'],
    ['版本', VERSION],
    ['关键字', keywordText],
    ['病因文案', cfg.keyword.label],
    ['时区', cfg.tzName],
    ['今日', dayKey(new Date(), cfg.tzName)],
    ['阶梯', muteRuleText(cfg.baseMuteMinutes, cfg.muteMaxMinutes)],
    ['D1', dbReady ? '<span class="ok">ok</span>' : '<span class="bad">不可用</span>'],
    ['BOT_TOKEN', cfg.botToken === '' ? '<span class="bad">未配置</span>' : '已配置'],
    ['ADMIN 快捷注册', cfg.adminSecret === '' ? '<span class="bad">未配置</span>' : '<span class="ok">已启用</span>'],
    ['WATCH_EDITS', cfg.watchEdits ? 'on' : 'off'],
  ];
  const body = rows.map(([key, value]) => `<tr><th>${escapeHtml(key)}</th><td>${value}</td></tr>`).join('\n');

  return (
    '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>TGDNSKiller</title><style>${PAGE_STYLE}</style></head><body><main>` +
    '<h1>TGDNSKiller</h1><p class="sub">Telegram 群组 DNS 泄露关键字拦截 Bot</p>' +
    `<table>${body}</table>` +
    '<footer>healthz: <code>/healthz</code> · 运维接口: <code>/admin/*</code></footer>' +
    '</main></body></html>'
  );
}
