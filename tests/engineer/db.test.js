/**
 * @file db.js：计数原子自增、update 去重、统计与重置。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  bumpViolation,
  claimUpdate,
  getDailyStats,
  getDaySummary,
  pingDatabase,
  resetUser,
} from '../../src/db.js';
import { createFakeDb, silenceConsole } from './helpers/harness.mjs';

test('bumpViolation 逐次自增并返回最新次数', async () => {
  const db = createFakeDb();
  const base = { chatId: -100, userId: 7, day: '2025-04-01', userName: 'A', username: 'a', now: 1000 };
  assert.equal(await bumpViolation(db, base), 1);
  assert.equal(await bumpViolation(db, { ...base, now: 2000 }), 2);
  assert.equal(await bumpViolation(db, { ...base, now: 3000 }), 3);
});

test('bumpViolation 按 chat + user + day 分行，换天从 1 重新开始', async () => {
  const db = createFakeDb();
  const base = { chatId: -100, userId: 7, userName: 'A', username: 'a', now: 1000 };
  assert.equal(await bumpViolation(db, { ...base, day: '2025-04-01' }), 1);
  assert.equal(await bumpViolation(db, { ...base, day: '2025-04-01' }), 2);
  assert.equal(await bumpViolation(db, { ...base, day: '2025-04-02' }), 1, '次日归零');
  assert.equal(await bumpViolation(db, { ...base, day: '2025-04-02', userId: 8 }), 1, '换用户归零');
  assert.equal(await bumpViolation(db, { ...base, day: '2025-04-02', chatId: -200 }), 1, '换群归零');
});

test('bumpViolation 在 RETURNING 为空时回退 SELECT', async () => {
  const db = createFakeDb({ returningEmpty: true });
  const base = { chatId: -100, userId: 7, day: '2025-04-01', userName: 'A', username: 'a', now: 1000 };
  assert.equal(await bumpViolation(db, base), 1);
  assert.equal(await bumpViolation(db, base), 2);
});

test('claimUpdate 首次为 true，重复投递为 false', async () => {
  const db = createFakeDb();
  const payload = { updateId: 555, chatId: -100, messageId: 10, userId: 7, now: 1000 };
  assert.equal(await claimUpdate(db, payload), true);
  assert.equal(await claimUpdate(db, payload), false);
  assert.equal(await claimUpdate(db, { ...payload, updateId: 556 }), true, '不同 update_id 互不影响');
});

test('getDailyStats 按次数倒序并限制条数', async () => {
  const db = createFakeDb();
  const day = '2025-04-01';
  const add = (userId, times) => {
    for (let i = 0; i < times; i += 1) {
      bumpViolation(db, { chatId: -100, userId, day, userName: `u${userId}`, username: '', now: 1000 + i });
    }
  };
  await add(1, 3);
  await add(2, 5);
  await add(3, 1);
  await bumpViolation(db, { chatId: -999, userId: 4, day, userName: 'other', username: '', now: 1000 });

  const rows = await getDailyStats(db, -100, day, 2);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.user_id), [2, 1]);
  assert.deepEqual(rows.map((r) => r.count), [5, 3]);
  assert.equal(rows[0].user_name, 'u2');
  assert.equal(typeof rows[0].first_seen, 'number');
});

test('getDaySummary 统计当日合计', async () => {
  const db = createFakeDb();
  const day = '2025-04-01';
  await bumpViolation(db, { chatId: -100, userId: 1, day, userName: 'a', username: '', now: 1 });
  await bumpViolation(db, { chatId: -100, userId: 1, day, userName: 'a', username: '', now: 2 });
  await bumpViolation(db, { chatId: -100, userId: 2, day, userName: 'b', username: '', now: 3 });
  assert.deepEqual(await getDaySummary(db, -100, day), { total: 3, users: 2 });
  assert.deepEqual(await getDaySummary(db, -100, '2025-04-02'), { total: 0, users: 0 });
});

test('resetUser 支持清空全部日期或指定日期', async () => {
  const db = createFakeDb();
  const base = { chatId: -100, userId: 7, userName: 'A', username: '', now: 1 };
  await bumpViolation(db, { ...base, day: '2025-04-01' });
  await bumpViolation(db, { ...base, day: '2025-04-02' });
  await bumpViolation(db, { ...base, day: '2025-04-02', userId: 8 });

  assert.equal(await resetUser(db, -100, 7, '2025-04-02'), 1);
  assert.equal(await resetUser(db, -100, 7), 1, '再清空剩余那条');
  assert.equal((await getDailyStats(db, -100, '2025-04-02', 20)).length, 1, '其他用户不受影响');
});

test('pingDatabase 在 D1 可用/不可用时的返回值', async () => {
  const restore = silenceConsole();
  try {
    assert.equal(await pingDatabase(createFakeDb()), true);
    assert.equal(await pingDatabase(undefined), false);
    assert.equal(
      await pingDatabase({
        prepare: () => ({
          first: async () => {
            throw new Error('db down');
          },
        }),
      }),
      false,
    );
  } finally {
    restore();
  }
});
