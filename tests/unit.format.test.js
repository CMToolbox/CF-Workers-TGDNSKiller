/**
 * @file 单元测试：src/format.js —— HTML 转义、显示名、患者提醒文案渲染。
 *
 * 提醒文案是用户可见的产品文案，按规格做**精确**断言（含换行、全角逗号、
 * <code>/<a> 标签顺序），任何多一个空格都算不通过。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { displayName, escapeHtml, renderNotice } from '../src/format.js';

import { NOTICE_TEMPLATE } from './helpers/stubs.js';

/** 规格里给出的标准提醒文案。 */
const EXPECTED_NOTICE =
  '患者: <a href="tg://user?id=100000001">Alice Wu</a>(<code>100000001</code>)\n' +
  '因DNS泄露犯病，禁言1个疗程';

/**
 * 渲染提醒（统一带上模板，避免依赖 config 的默认值）。
 * @param {Record<string, unknown>} overrides 覆盖项。
 * @returns {string} 渲染结果。
 */
function render(overrides = {}) {
  return renderNotice({
    template: NOTICE_TEMPLATE,
    userId: 100000001,
    name: 'Alice Wu',
    reason: 'DNS泄露',
    courses: 1,
    minutes: 5,
    ...overrides,
  });
}

// ------------------------------------------------------------- escapeHtml

test('escapeHtml：五个敏感字符全部转义', () => {
  assert.equal(escapeHtml('&'), '&amp;');
  assert.equal(escapeHtml('<'), '&lt;');
  assert.equal(escapeHtml('>'), '&gt;');
  assert.equal(escapeHtml('"'), '&quot;');
  assert.equal(escapeHtml("'"), '&#39;');
  assert.equal(escapeHtml('&<>"\''), '&amp;&lt;&gt;&quot;&#39;');
});

test('escapeHtml：& 必须先于其它字符转义，避免二次转义', () => {
  // 输入已经是实体时，& 会被转义成 &amp;lt; —— 这是正确的“不信任输入”行为
  assert.equal(escapeHtml('a&amp;b'), 'a&amp;amp;b');
  assert.equal(escapeHtml('<b>hack</b>'), '&lt;b&gt;hack&lt;/b&gt;');
});

test('escapeHtml：null/undefined 为空串，数字原样', () => {
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
  assert.equal(escapeHtml(0), '0');
});

// ------------------------------------------------------------ displayName

test('displayName：first_name + last_name', () => {
  assert.equal(displayName({ first_name: 'Alice', last_name: 'Wu' }), 'Alice Wu');
});

test('displayName：只有 first_name 时不带尾随空格', () => {
  assert.equal(displayName({ first_name: 'Alice' }), 'Alice');
  assert.equal(displayName({ first_name: '  Alice  ', last_name: '   ' }), 'Alice');
});

test('displayName：没有 first_name 时用 username', () => {
  assert.equal(displayName({ username: 'william_wu' }), 'william_wu');
  assert.equal(displayName({ first_name: '', username: 'william_wu' }), 'william_wu');
});

test('displayName：全空 / null 用「无名氏」', () => {
  assert.equal(displayName({}), '无名氏');
  assert.equal(displayName({ first_name: '', last_name: '', username: '' }), '无名氏');
  assert.equal(displayName(null), '无名氏');
  assert.equal(displayName(undefined), '无名氏');
});

// ----------------------------------------------------------- renderNotice

test('renderNotice：两行文案精确匹配规格', () => {
  assert.equal(render(), EXPECTED_NOTICE);
});

test('renderNotice：恰好两行、无多余空白', () => {
  const lines = render().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], '患者: <a href="tg://user?id=100000001">Alice Wu</a>(<code>100000001</code>)');
  assert.equal(lines[1], '因DNS泄露犯病，禁言1个疗程');
});

test('renderNotice：courses 变量生效（第 4 次 = 4 个疗程）', () => {
  const text = render({ courses: 4 });
  assert.equal(text.split('\n')[1], '因DNS泄露犯病，禁言4个疗程');
  assert.match(text, /禁言4个疗程$/);
});

test('renderNotice：名字里的 < & " 被转义，不会破坏 HTML 结构', () => {
  const text = render({ name: '<b>hack</b>' });
  assert.ok(text.includes('&lt;b&gt;hack&lt;/b&gt;'), `实际输出：${text}`);
  assert.ok(!text.includes('<b>hack</b>'), '用户昵称不得以裸 HTML 形式进入消息');
  assert.equal(text.split('\n')[1], '因DNS泄露犯病，禁言1个疗程');
});

test('renderNotice：名字里的双引号与 & 也被转义', () => {
  const text = render({ name: 'Tom & "Jerry"' });
  assert.ok(text.includes('Tom &amp; &quot;Jerry&quot;'), `实际输出：${text}`);
});

test('renderNotice：{user} 已含 <a>，模板不得二次包裹', () => {
  const text = render();
  const anchors = text.match(/<a /g) ?? [];
  assert.equal(anchors.length, 1, `只应有一个 <a>，实际 ${anchors.length} 个：${text}`);
  assert.ok(!text.includes('<a href="tg://user?id=100000001"><a '), '不得出现嵌套 <a>');
});

test('renderNotice：名字里含 {id} 字样不会被二次展开', () => {
  const text = render({ name: '{id}' });
  assert.equal(
    text,
    '患者: <a href="tg://user?id=100000001">{id}</a>(<code>100000001</code>)\n因DNS泄露犯病，禁言1个疗程',
    `实际输出：${text}`,
  );
});

test('renderNotice：{actual_minutes} 占位符渲染实际分钟，{minutes} 渲染理论分钟', () => {
  const template = '理论{minutes}分钟/实际{actual_minutes}分钟/疗程{courses}';
  const text = renderNotice({
    template,
    userId: 100000001,
    name: 'Alice Wu',
    reason: 'DNS泄露',
    courses: 4,
    minutes: 40,
    actualMinutes: 20,
    actual_minutes: 20,
  });
  assert.equal(text, '理论40分钟/实际20分钟/疗程4', `实际输出：${text}`);
});

test('renderNotice：reason 里的 HTML 被转义', () => {
  const text = render({ reason: '<script>x</script>' });
  assert.ok(text.includes('&lt;script&gt;x&lt;/script&gt;'), `实际输出：${text}`);
});
