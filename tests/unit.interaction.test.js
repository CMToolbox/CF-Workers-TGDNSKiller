/**
 * @file 互动病历的纯函数：callback_data 解析、按钮键盘、名单渲染、拒绝文案。
 *
 * 这些函数不碰 IO，直接断言语义即可；真正“点了按钮之后发生了什么”在
 * tests/integration.interaction.test.js 里用 fetch payload 验证。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { userMention } from '../src/format.js';
import {
  ACTION_DISCHARGE,
  ACTION_DOSE,
  buildNoticeKeyboard,
  parseCallbackData,
  rejectToast,
  renderSessionText,
  resolveActionRank,
} from '../src/interaction.js';

test('parseCallbackData：把 mz:d / mz:r 解析成动作 + sessionId', () => {
  assert.deepEqual(parseCallbackData('mz:d:7'), { action: ACTION_DOSE, sessionId: 7 });
  assert.deepEqual(parseCallbackData('mz:r:12'), { action: ACTION_DISCHARGE, sessionId: 12 });
  assert.deepEqual(parseCallbackData('mz:d:1234567890'), { action: ACTION_DOSE, sessionId: 1234567890 });
});

test('parseCallbackData：任何畸形数据都返回 null（回调不能抛异常）', () => {
  for (const data of [
    '',
    'mz',
    'mz:d',
    'mz:d:',
    'mz:d:0',
    'mz:d:-1',
    'mz:d:abc',
    'mz:x:1',
    'mz:d:1:2',
    'other:d:1',
    'MD:d:1',
    null,
    undefined,
    123,
    ['mz:d:1'],
  ]) {
    assert.equal(parseCallbackData(data), null, `应拒绝 ${JSON.stringify(data)}`);
  }
});

test('buildNoticeKeyboard：两个按钮，callback_data 形如 mz:d:<id> / mz:r:<id> 且在 64 字节内', () => {
  const keyboard = buildNoticeKeyboard(42);
  assert.equal(keyboard.inline_keyboard.length, 1, '单行两个按钮');
  const row = keyboard.inline_keyboard[0];
  assert.equal(row.length, 2);
  assert.deepEqual(row.map((button) => button.callback_data), ['mz:d:42', 'mz:r:42']);
  assert.match(row[0].text, /加大药量/, '第一个按钮是加大药量');
  assert.match(row[1].text, /申请出院/, '第二个按钮是申请出院');
  for (const button of row) {
    assert.ok(Buffer.byteLength(button.callback_data, 'utf8') <= 64, 'callback_data 不得超过 64 字节');
  }
});

test('buildNoticeKeyboard：按钮文案只写动作名，不再显示加减分钟数', () => {
  const row = buildNoticeKeyboard(7).inline_keyboard[0];
  assert.equal(row[0].text, '💉 加大药量', '加大药量按钮文案');
  assert.equal(row[1].text, '🏠 申请出院', '申请出院按钮文案');
  for (const button of row) {
    assert.ok(!button.text.includes('分钟'), `按钮不得再显示分钟提示：${button.text}`);
    assert.ok(!/[+-]\d/.test(button.text), `按钮不得再显示 +N / -N：${button.text}`);
  }
});

test('buildNoticeKeyboard：非法 sessionId 不会产出 NaN 按钮', () => {
  for (const bad of [0, -3, 'abc', null, undefined, Number.NaN]) {
    const keyboard = buildNoticeKeyboard(bad);
    for (const button of keyboard.inline_keyboard[0]) {
      assert.match(button.callback_data, /^mz:[dr]:0$/, `非法入参应退化为 0：${button.callback_data}`);
    }
  }
});

test('renderSessionText：无点击时不追加任何空行', () => {
  const base = '👤 <b>患者</b>: Alice';
  assert.equal(renderSessionText({ baseText: base, actions: [] }), base);
  assert.equal(renderSessionText({ baseText: base, actions: [], discharged: false }), base);
  assert.equal(renderSessionText({ baseText: base }), base, 'actions 缺省也按空处理');
});

test('renderSessionText：两类名单一行一类，按点击顺序用「、」连接', () => {
  const base = '病历原文';
  const actions = [
    { user_id: 1, action: ACTION_DOSE, user_name: 'Bob', username: 'bob' },
    { user_id: 2, action: ACTION_DISCHARGE, user_name: 'Carol', username: '' },
    { user_id: 3, action: ACTION_DOSE, user_name: 'Dave', username: '' },
  ];
  assert.equal(
    renderSessionText({ baseText: base, actions }),
    `${base}\n🩺 <b>专家会诊</b>: ${userMention(1, 'Bob')}、${userMention(3, 'Dave')}` +
      `\n🏠 <b>患者家属</b>: ${userMention(2, 'Carol')}`,
    '名单按点击顺序、两类互不排斥',
  );
  assert.equal(
    renderSessionText({ baseText: base, actions, discharged: true }),
    `${base}\n🩺 <b>专家会诊</b>: ${userMention(1, 'Bob')}、${userMention(3, 'Dave')}` +
      `\n🏠 <b>患者家属</b>: ${userMention(2, 'Carol')}\n\n🏥 <b>患者已出院</b>`,
    '出院提示单独起一行并前置空行',
  );
});

test('renderSessionText：名单里的名字经 userMention 转义，不会把 HTML 打崩', () => {
  const text = renderSessionText({
    baseText: '病历',
    actions: [{ user_id: 9, action: ACTION_DOSE, user_name: 'A<b>&C', username: '' }],
  });
  assert.ok(!text.includes('A<b>&C'), '原始尖括号必须被转义');
  assert.ok(text.includes(userMention(9, 'A<b>&C')));
  assert.ok(text.includes('A&lt;b&gt;&amp;C'));
});

test('renderSessionText：名字缺失时回落到 @username，再回落到“无名氏”', () => {
  const withUsername = renderSessionText({
    baseText: 'b',
    actions: [{ user_id: 1, action: ACTION_DOSE, user_name: '', username: 'only_name' }],
  });
  assert.ok(withUsername.includes(userMention(1, 'only_name')));

  const anonymous = renderSessionText({
    baseText: 'b',
    actions: [{ user_id: 2, action: ACTION_DISCHARGE, user_name: '', username: '' }],
  });
  assert.ok(anonymous.includes(userMention(2, '无名氏')));
});

test('renderSessionText：未知动作被忽略（不会渲染出空名单行）', () => {
  const text = renderSessionText({
    baseText: 'b',
    actions: [{ user_id: 1, action: 'weird', user_name: 'X', username: '' }],
  });
  assert.equal(text, 'b');
});

test('rejectToast：重复与互斥点击给出不同措辞', () => {
  assert.equal(rejectToast(ACTION_DOSE, ACTION_DISCHARGE), '您已加大药量，不能再申请出院');
  assert.equal(rejectToast(ACTION_DISCHARGE, ACTION_DOSE), '您已申请出院，不能再加大药量');
  assert.equal(rejectToast(ACTION_DOSE, ACTION_DOSE), '您已参与过本次会诊');
  assert.equal(rejectToast(ACTION_DISCHARGE, ACTION_DISCHARGE), '您已参与过本次会诊');
  assert.equal(rejectToast('', ACTION_DOSE), '您已参与过本次会诊', '查不到旧记录也按已参与处理');
});

test('resolveActionRank：两类动作各自独立编号，序号按参与顺序 1-based 递增', () => {
  const actions = [
    { user_id: 1, action: ACTION_DOSE },
    { user_id: 2, action: ACTION_DISCHARGE },
    { user_id: 3, action: ACTION_DOSE },
    { user_id: 4, action: ACTION_DISCHARGE },
    { user_id: 5, action: ACTION_DOSE },
  ];
  // 加大药量：1 → 1、3 → 2、5 → 3；申请出院：2 → 1、4 → 2（不与加药共用序号）。
  assert.deepEqual(resolveActionRank(actions, 1, ACTION_DOSE), { rank: 1, total: 3 });
  assert.deepEqual(resolveActionRank(actions, 3, ACTION_DOSE), { rank: 2, total: 3 });
  assert.deepEqual(resolveActionRank(actions, 5, ACTION_DOSE), { rank: 3, total: 3 });
  assert.deepEqual(resolveActionRank(actions, 2, ACTION_DISCHARGE), { rank: 1, total: 2 });
  assert.deepEqual(resolveActionRank(actions, 4, ACTION_DISCHARGE), { rank: 2, total: 2 });
});

test('resolveActionRank：动作不匹配 / 找不到人 / 畸形输入都只返回 rank=0（不会崩）', () => {
  const actions = [{ user_id: 1, action: ACTION_DOSE }, null, { user_id: 2, action: 'weird' }];
  // 用户 1 只在 dose 里，用 discharge 去查就定位不到。
  assert.deepEqual(resolveActionRank(actions, 1, ACTION_DISCHARGE), { rank: 0, total: 0 });
  // 用户 2 的动作是未知值，不参与任何一个动作的计数。
  assert.deepEqual(resolveActionRank(actions, 2, ACTION_DOSE), { rank: 0, total: 1 });
  // 列表里根本没有的人。
  assert.deepEqual(resolveActionRank(actions, 999, ACTION_DOSE), { rank: 0, total: 1 });
  // 非数组 / 空数组。
  for (const bad of [undefined, null, 'x', 42, {}]) {
    assert.deepEqual(resolveActionRank(bad, 1, ACTION_DOSE), { rank: 0, total: 0 });
  }
});

// ------------------------------------------------ 疗程算式（默认模板卡片）

/** 默认模板渲染出来的病历卡：疗程行 = 5分钟 / 12:06。 */
const CARD =
  '👤 <b>患者</b>: <a href="tg://user?id=1">Alice</a>(<code>1</code>)\n' +
  '📋 <b>确诊</b>: 急性 <b>DNS泄露</b> 综合征\n' +
  '💊 <b>医嘱</b>: 禁言1个疗程\n' +
  '⏱ <b>疗程</b>: 5分钟（12:06 自动出院）';

/** 上海 12:06 对应的 unix 秒（与 CARD 里的时间同刻）。 */
const UNTIL_1206 = Math.floor(Date.parse('2026-12-13T04:06:00Z') / 1000);

/**
 * 构造期望的病历卡：只替换「疗程」行的分钟算式与时刻。
 * @param {string} minutes 分钟算式，如 `5+1` / `5-1` / `5`。
 * @param {string} until HH:MM。
 * @returns {string} 期望正文。
 */
function card(minutes, until) {
  return CARD.replace(
    /⏱ <b>疗程<\/b>: 5分钟（12:06 自动出院）/,
    `⏱ <b>疗程</b>: ${minutes}分钟（${until} 自动出院）`,
  );
}

/**
 * 一条参与记录。
 * @param {number} userId 用户 id。
 * @param {string} action 动作。
 * @returns {{user_id: number, action: string, user_name: string, username: string}} 记录。
 */
function participant(userId, action) {
  return { user_id: userId, action, user_name: `U${userId}`, username: '' };
}

test('疗程算式：无点击时一个字都不改（即使传了 untilTs 也没变化）', () => {
  assert.equal(renderSessionText({ baseText: CARD, actions: [] }), CARD);
  assert.equal(renderSessionText({ baseText: CARD, actions: [], untilTs: UNTIL_1206, tzName: 'Asia/Shanghai' }), CARD);
  assert.equal(
    renderSessionText({ baseText: CARD, actions: [], discharged: true, untilTs: UNTIL_1206, tzName: 'Asia/Shanghai' }),
    `${CARD}\n\n🏥 <b>患者已出院</b>`,
  );
});

test('疗程算式：加大药量按序号递增（第 1 人 +1、第 2 人 +2 → 累计 +3），括号时间跟着 untilTs 走', () => {
  const one = renderSessionText({
    baseText: CARD,
    actions: [participant(1, ACTION_DOSE)],
    untilTs: UNTIL_1206 + 60,
    tzName: 'Asia/Shanghai',
  });
  assert.ok(one.startsWith(card('5+1', '12:07')), `实际：${one}`);
  assert.ok(one.includes(`🩺 <b>专家会诊</b>: ${userMention(1, 'U1')}`), '名单行照旧追加');

  const two = renderSessionText({
    baseText: CARD,
    actions: [participant(1, ACTION_DOSE), participant(2, ACTION_DOSE)],
    untilTs: UNTIL_1206 + 180,
    tzName: 'Asia/Shanghai',
  });
  assert.ok(two.startsWith(card('5+3', '12:09')), `两人 +1 +2 → 累计 +3，实际：${two}`);

  const three = renderSessionText({
    baseText: CARD,
    actions: [participant(1, ACTION_DOSE), participant(2, ACTION_DOSE), participant(3, ACTION_DOSE)],
    untilTs: UNTIL_1206 + 360,
    tzName: 'Asia/Shanghai',
  });
  assert.ok(three.startsWith(card('5+6', '12:12')), `三人 +1 +2 +3 → 累计 +6，实际：${three}`);
});

test('疗程算式：申请出院同样按序号递增（-1 / 累计 -3），与加大药量各自独立计数', () => {
  const one = renderSessionText({
    baseText: CARD,
    actions: [participant(1, ACTION_DISCHARGE)],
    untilTs: UNTIL_1206 - 60,
    tzName: 'Asia/Shanghai',
  });
  assert.ok(one.startsWith(card('5-1', '12:05')), `实际：${one}`);

  const two = renderSessionText({
    baseText: CARD,
    actions: [participant(1, ACTION_DISCHARGE), participant(2, ACTION_DISCHARGE)],
    untilTs: UNTIL_1206 - 180,
    tzName: 'Asia/Shanghai',
  });
  assert.ok(two.startsWith(card('5-3', '12:03')), `两人 -1 -2 → 累计 -3，实际：${two}`);

  // 两类动作各自独立编号：加药 1 人（第 1 个）+1、出院 2 人（第 1、2 个）-3 → 净 -2。
  const mixed = renderSessionText({
    baseText: CARD,
    actions: [
      participant(1, ACTION_DOSE),
      participant(2, ACTION_DISCHARGE),
      participant(3, ACTION_DISCHARGE),
    ],
    untilTs: UNTIL_1206 - 120,
    tzName: 'Asia/Shanghai',
  });
  assert.ok(mixed.startsWith(card('5-2', '12:04')), `净额 = +1 -3 = -2，实际：${mixed}`);
});

test('疗程算式：一加一减净 0 时回落到 5分钟（时间仍同步到当前 until）', () => {
  const text = renderSessionText({
    baseText: CARD,
    actions: [participant(1, ACTION_DOSE), participant(2, ACTION_DISCHARGE)],
    untilTs: UNTIL_1206,
    tzName: 'Asia/Shanghai',
  });
  assert.ok(text.startsWith(card('5', '12:06')), `实际：${text}`);
  assert.ok(!text.includes('+0') && !text.includes('-0'), '净 0 不得写出 +0 / -0');
});

test('疗程算式：基准分钟取原文里的数字（10分钟卡 → 10+1分钟）', () => {
  const card10 = CARD.replace('5分钟（12:06 自动出院）', '10分钟（12:06 自动出院）');
  const text = renderSessionText({
    baseText: card10,
    actions: [participant(1, ACTION_DOSE)],
    untilTs: UNTIL_1206 + 60,
    tzName: 'Asia/Shanghai',
  });
  assert.ok(text.startsWith(card10.replace('10分钟（12:06 自动出院）', '10+1分钟（12:07 自动出院）')), `实际：${text}`);
});

test('疗程算式：时刻按 tzName 渲染（同一 untilTs 在 UTC 下是 04:06）', () => {
  const text = renderSessionText({
    baseText: CARD,
    actions: [participant(1, ACTION_DOSE)],
    untilTs: UNTIL_1206,
    tzName: 'UTC',
  });
  assert.ok(text.startsWith(card('5+1', '04:06')), `实际：${text}`);
});

test('疗程算式：untilTs 缺失/非法时保留原文时间，只改分钟算式', () => {
  for (const untilTs of [undefined, 0, -1, Number.NaN, 'abc', null]) {
    const text = renderSessionText({
      baseText: CARD,
      actions: [participant(1, ACTION_DOSE)],
      untilTs,
    });
    assert.ok(text.startsWith(card('5+1', '12:06')), `untilTs=${String(untilTs)} 时实际：${text}`);
    assert.ok(!text.includes('NaN'), '不得渲染出 NaN 时间');
  }
});

test('疗程算式：baseText 不是默认模板（没有“疗程”行）时不崩、不改原文', () => {
  const custom = '患者: <a href="tg://user?id=1">Alice</a>(<code>1</code>)\n因DNS泄露犯病，禁言1个疗程';
  const text = renderSessionText({
    baseText: custom,
    actions: [participant(1, ACTION_DOSE)],
    untilTs: UNTIL_1206 + 60,
    tzName: 'Asia/Shanghai',
  });
  assert.equal(text, `${custom}\n🩺 <b>专家会诊</b>: ${userMention(1, 'U1')}`, '自定义模板原文一字不动');
  assert.ok(!text.includes('自动出院'));

  // 空/缺失 baseText 也不能抛异常。
  assert.equal(renderSessionText({ baseText: '', actions: [] }), '');
  assert.equal(renderSessionText({ baseText: undefined, actions: [] }), '');
});

test('疗程算式：已出院时照旧保留算式与出院提示', () => {
  const text = renderSessionText({
    baseText: CARD,
    actions: [participant(1, ACTION_DOSE), participant(2, ACTION_DISCHARGE)],
    discharged: true,
    untilTs: UNTIL_1206 + 60,
    tzName: 'Asia/Shanghai',
  });
  assert.equal(
    text,
    `${card('5', '12:07')}\n🩺 <b>专家会诊</b>: ${userMention(1, 'U1')}` +
      `\n🏠 <b>患者家属</b>: ${userMention(2, 'U2')}\n\n🏥 <b>患者已出院</b>`,
  );
});
