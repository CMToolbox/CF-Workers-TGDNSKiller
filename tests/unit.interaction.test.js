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
