/**
 * @file 单元测试：src/config.js —— env 归一化、关键字匹配器、阶梯配置。
 *
 * 全部通过公开入口 loadConfig() 驱动，不依赖内部辅助函数是否导出，
 * 这样工程师重构 config.js 内部实现时测试仍然有效。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadConfig } from '../src/config.js';

import { BOT_TOKEN } from './helpers/stubs.js';

/**
 * 取「基准分钟」配置（字段名容错：规格未强制命名）。
 * @param {any} cfg 配置对象。
 * @returns {number} 基准分钟。
 */
function baseOf(cfg) {
  const value = cfg.baseMuteMinutes ?? cfg.baseMinutes ?? cfg.muteBaseMinutes;
  assert.notEqual(value, undefined, 'config 未暴露基准分钟字段（期望 cfg.baseMuteMinutes）');
  return value;
}

/**
 * 取「封顶分钟」配置（0 表示不封顶）。
 * @param {any} cfg 配置对象。
 * @returns {number} 封顶分钟。
 */
function maxOf(cfg) {
  const value = cfg.muteMaxMinutes ?? cfg.maxMuteMinutes ?? cfg.muteMax;
  assert.notEqual(value, undefined, 'config 未暴露封顶分钟字段（期望 cfg.muteMaxMinutes，0=不封顶）');
  return value;
}

// ------------------------------------------------------------------ 默认值

test('默认值：空 env 下关键字为 /DNS泄[露漏]/i 且未降级', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.keyword.source, 'DNS泄[露漏]');
  assert.equal(cfg.keyword.flags, 'i');
  assert.equal(cfg.keyword.degraded, false);
  assert.equal(cfg.keyword.label, 'DNS泄露', '默认正则不得原样进文案，label 应是人类可读的「DNS泄露」');
});

test('默认值：时区 Asia/Shanghai，base=5 分钟，封顶=0（不封顶）', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.tzName, 'Asia/Shanghai');
  assert.equal(baseOf(cfg), 5);
  assert.equal(maxOf(cfg), 0);
});

test('默认值：BOT_TOKEN 缺省为空串，其余开关为安全默认', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.botToken, '');
  assert.equal('exemptAdmins' in cfg, false, 'EXEMPT_ADMINS 已从配置中移除');
  assert.equal(cfg.watchEdits, false, 'WATCH_EDITS 缺省为 false');
  assert.equal(cfg.webhookSecret, '');
  assert.equal(cfg.adminSecret, '');
});

test('默认值：提醒文案模板含 患者/诊断 与 {punish} 派生块', () => {
  const cfg = loadConfig({});
  for (const placeholder of ['{user}', '{id}', '{reason}', '{punish}']) {
    assert.ok(cfg.noticeTemplate.includes(placeholder), `模板缺少 ${placeholder}：${cfg.noticeTemplate}`);
  }
  assert.ok(cfg.noticeTemplate.includes('<b>患者</b>'), '患者标签应加粗');
  assert.ok(cfg.noticeTemplate.includes('<b>诊断</b>'), '诊断标签应加粗');
  assert.ok(!cfg.noticeTemplate.includes('🏥'), '已按需求移除接诊头行');
});

// ------------------------------------------------------------ 关键字匹配

test('关键字：默认配置同时命中「泄露」与错别字「泄漏」（含大小写与上下文）', () => {
  const cfg = loadConfig({});
  // 原「泄露」写法仍命中
  assert.equal(cfg.keyword.test('dns泄露'), true);
  assert.equal(cfg.keyword.test('DNS泄露'), true);
  assert.equal(cfg.keyword.test('Dns泄露'), true);
  assert.equal(cfg.keyword.test('今天遇到 DNS泄露 了'), true);
  // 回归：错别字「泄漏」写法必须命中
  assert.equal(cfg.keyword.test('DNS泄漏'), true, '错别字「DNS泄漏」必须命中');
  assert.equal(cfg.keyword.test('dns泄漏'), true);
  assert.equal(cfg.keyword.test('Dns泄漏'), true);
  assert.equal(cfg.keyword.test('今天遇到 DNS泄漏 了'), true);
});

test('关键字：不含关键字 / 中间带空格 不命中', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.keyword.test('hello world'), false);
  assert.equal(cfg.keyword.test('DNS 泄露'), false, '默认正则不允许空格，不应命中');
  assert.equal(cfg.keyword.test('DNS 泄漏'), false, '默认正则不允许空格，不应命中（含错别字）');
  assert.equal(cfg.keyword.test('dns'), false);
  assert.equal(cfg.keyword.test(''), false);
});

test('关键字：flags 只给 u 时区分大小写', () => {
  const cfg = loadConfig({ KEYWORD_PATTERN: 'DNS泄露', KEYWORD_FLAGS: 'u' });
  assert.equal(cfg.keyword.flags, 'u');
  assert.equal(cfg.keyword.test('DNS泄露'), true);
  assert.equal(cfg.keyword.test('dns泄露'), false);
});

test('关键字：KEYWORD_LABEL 覆盖提醒文案里的病因文字', () => {
  const cfg = loadConfig({ KEYWORD_LABEL: 'DNS泄漏' });
  assert.equal(cfg.keyword.label, 'DNS泄漏');
  assert.equal(cfg.keyword.source, 'DNS泄[露漏]', 'label 覆盖不影响匹配用的源串');
});

test('关键字：非默认 pattern 且 KEYWORD_LABEL 留空时，label 仍取 pattern 原文', () => {
  const cfg = loadConfig({ KEYWORD_PATTERN: 'DNS泄露|dnsleak' });
  assert.equal(cfg.keyword.source, 'DNS泄露|dnsleak');
  assert.equal(cfg.keyword.label, 'DNS泄露|dnsleak', '只有默认正则才换成默认 label');
});

test('关键字：KEYWORD_LABEL 显式设为空串时默认正则仍显示「DNS泄露」', () => {
  const cfg = loadConfig({ KEYWORD_LABEL: '   ' });
  assert.equal(cfg.keyword.label, 'DNS泄露');
});

// -------------------------------------------------------- 正则降级（容错）

test('正则降级：非法正则不抛错，退化为字面量子串包含', () => {
  let cfg;
  assert.doesNotThrow(() => {
    cfg = loadConfig({ KEYWORD_PATTERN: '(DNS泄露' });
  }, '非法正则必须降级，不能让 loadConfig 抛错');
  assert.equal(cfg.keyword.degraded, true);
  assert.equal(cfg.keyword.test('前缀 (DNS泄露 后缀'), true, '降级后按字面量包含匹配');
  assert.equal(cfg.keyword.test('DNS泄露'), false, "字面量包含完整原串 '(DNS泄露' 才算命中");
});

test('正则降级：超长 pattern（>256）降级且不抛错', () => {
  const longPattern = 'a'.repeat(300);
  let cfg;
  assert.doesNotThrow(() => {
    cfg = loadConfig({ KEYWORD_PATTERN: longPattern });
  });
  assert.equal(cfg.keyword.degraded, true);
  assert.equal(cfg.keyword.test(`xx${longPattern}yy`), true);
  assert.equal(cfg.keyword.test('yy'), false);
});

test('正则降级：降级后仍遵守 flags 的大小写语义', () => {
  const insensitive = loadConfig({ KEYWORD_PATTERN: '(dns泄露', KEYWORD_FLAGS: 'i' });
  assert.equal(insensitive.keyword.degraded, true);
  assert.equal(insensitive.keyword.test('(DNS泄露'), true);

  const sensitive = loadConfig({ KEYWORD_PATTERN: '(dns泄露', KEYWORD_FLAGS: 'u' });
  assert.equal(sensitive.keyword.degraded, true);
  assert.equal(sensitive.keyword.test('(DNS泄露'), false);
});

// -------------------------------------------------------- flags 归一化

test('flags 归一化：大写转小写、去重、丢弃 g/y 等有状态 flags', () => {
  assert.equal(loadConfig({ KEYWORD_FLAGS: 'I' }).keyword.flags, 'i');
  assert.equal(loadConfig({ KEYWORD_FLAGS: 'IG' }).keyword.flags, 'i');
  assert.equal(loadConfig({ KEYWORD_FLAGS: 'ii' }).keyword.flags, 'i');
  assert.equal(loadConfig({ KEYWORD_FLAGS: 'is' }).keyword.flags, 'is');
  assert.equal(loadConfig({ KEYWORD_FLAGS: 'gy' }).keyword.flags, 'i', '无有效 flags 时回落默认 i');
  assert.equal(loadConfig({ KEYWORD_FLAGS: '   ' }).keyword.flags, 'i');
  assert.equal(loadConfig({}).keyword.flags, 'i');
});

test('flags 归一化：s 生效（点号可匹配换行）', () => {
  const cfg = loadConfig({ KEYWORD_PATTERN: 'DNS.泄露', KEYWORD_FLAGS: 'is' });
  assert.equal(cfg.keyword.flags, 'is');
  assert.equal(cfg.keyword.test('DNS\n泄露'), true);
});

// ----------------------------------------------------- BASE_MUTE_MINUTES

test('BASE_MUTE_MINUTES：缺省 5', () => {
  assert.equal(baseOf(loadConfig({})), 5);
  assert.equal(baseOf(loadConfig({ BASE_MUTE_MINUTES: '' })), 5);
});

test('BASE_MUTE_MINUTES：合法值生效（含前后空白）', () => {
  assert.equal(baseOf(loadConfig({ BASE_MUTE_MINUTES: '10' })), 10);
  assert.equal(baseOf(loadConfig({ BASE_MUTE_MINUTES: ' 8 ' })), 8);
  assert.equal(baseOf(loadConfig({ BASE_MUTE_MINUTES: '1' })), 1);
});

test('BASE_MUTE_MINUTES：非法值回落 5', () => {
  // 注：实现用 parseInt 做宽松解析（'3.5x' 会被读成 3），这是有意的容错，
  // 这里只断言“完全无法解析 / 非正数”这类明确的非法值。
  for (const raw of ['abc', '0', '-3', 'NaN', '']) {
    assert.equal(baseOf(loadConfig({ BASE_MUTE_MINUTES: raw })), 5, `BASE_MUTE_MINUTES=${raw} 应回落 5`);
  }
});

// ------------------------------------------------------ MUTE_MAX_MINUTES

test('MUTE_MAX_MINUTES：缺省 0（语义 = 不封顶）', () => {
  assert.equal(maxOf(loadConfig({})), 0);
  assert.equal(maxOf(loadConfig({ MUTE_MAX_MINUTES: '0' })), 0, '0 必须原样保留，表示不封顶');
});

test('MUTE_MAX_MINUTES：正数生效，负数/非法回落 0', () => {
  assert.equal(maxOf(loadConfig({ MUTE_MAX_MINUTES: '100' })), 100);
  assert.equal(maxOf(loadConfig({ MUTE_MAX_MINUTES: '-1' })), 0);
  assert.equal(maxOf(loadConfig({ MUTE_MAX_MINUTES: 'abc' })), 0);
});

// ----------------------------------------------------------- 其它环境变量

test('BOT_TOKEN：去首尾空白，空串保持空串', () => {
  assert.equal(loadConfig({ BOT_TOKEN: `  ${BOT_TOKEN}  ` }).botToken, BOT_TOKEN);
  assert.equal(loadConfig({ BOT_TOKEN: '   ' }).botToken, '');
  assert.equal(loadConfig({}).botToken, '');
});

test('TZ_NAME：非法时区回退 Asia/Shanghai', () => {
  assert.equal(loadConfig({ TZ_NAME: 'Asia/Shanghai' }).tzName, 'Asia/Shanghai');
  assert.equal(loadConfig({ TZ_NAME: 'UTC' }).tzName, 'UTC');
  assert.equal(loadConfig({ TZ_NAME: 'Not/A-Zone' }).tzName, 'Asia/Shanghai');
  assert.equal(loadConfig({ TZ_NAME: '' }).tzName, 'Asia/Shanghai');
});

test('开关解析：WATCH_EDITS 支持 true/false/1/0/on/off；EXEMPT_ADMINS 已废弃不生效', () => {
  assert.equal(loadConfig({ WATCH_EDITS: 'true' }).watchEdits, true);
  assert.equal(loadConfig({ WATCH_EDITS: 'off' }).watchEdits, false);
  assert.equal(loadConfig({ WATCH_EDITS: 'maybe' }).watchEdits, false, '无法识别的值回落默认 false');
  // EXEMPT_ADMINS 已移除：无论给什么值都不应出现在配置里，也不影响其它字段
  for (const value of ['true', 'false', '0', 'on']) {
    assert.equal('exemptAdmins' in loadConfig({ EXEMPT_ADMINS: value }), false, `EXEMPT_ADMINS=${value} 不应再生效`);
  }
});

test('loadConfig 永不抛异常：undefined env 与各种脏配置', () => {
  assert.doesNotThrow(() => loadConfig(undefined));
  assert.doesNotThrow(() => loadConfig(null));
  assert.doesNotThrow(() =>
    loadConfig({
      KEYWORD_PATTERN: '(',
      KEYWORD_FLAGS: 'gz',
      TZ_NAME: '??',
      BASE_MUTE_MINUTES: 'x',
      MUTE_MAX_MINUTES: 'y',
      PERM_CACHE_TTL: '-1',
    }),
  );
});

test('PERM_CACHE_TTL：秒转毫秒，非法回落 60 秒', () => {
  assert.equal(loadConfig({ PERM_CACHE_TTL: '0' }).permCacheTtlMs, 0);
  assert.equal(loadConfig({ PERM_CACHE_TTL: '30' }).permCacheTtlMs, 30000);
  assert.equal(loadConfig({ PERM_CACHE_TTL: '-5' }).permCacheTtlMs, 60000);
  assert.equal(loadConfig({ PERM_CACHE_TTL: 'oops' }).permCacheTtlMs, 60000);
});
