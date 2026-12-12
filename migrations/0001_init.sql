-- 0001_init.sql —— 违规计数与 update 去重表
-- 计数维度：chat_id + user_id + day（day 为 TZ_NAME 下的本地日期）
-- 次日主键天然不同 => 计数自动从 5 分钟档重新开始，无需定时任务清理。

CREATE TABLE IF NOT EXISTS violations (
  chat_id    INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  day        TEXT    NOT NULL,           -- 本地日期 YYYY-MM-DD（TZ_NAME）
  count      INTEGER NOT NULL DEFAULT 0,
  user_name  TEXT,
  username   TEXT,
  first_seen INTEGER,
  last_seen  INTEGER,
  PRIMARY KEY (chat_id, user_id, day)
);

CREATE INDEX IF NOT EXISTS idx_violations_chat_day ON violations (chat_id, day);
CREATE INDEX IF NOT EXISTS idx_violations_user ON violations (user_id, day);

-- Telegram webhook 超时会重投同一 update_id，用主键去重防止禁言翻倍。
CREATE TABLE IF NOT EXISTS handled_updates (
  update_id  INTEGER PRIMARY KEY,
  chat_id    INTEGER,
  message_id INTEGER,
  user_id    INTEGER,
  created_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_handled_created ON handled_updates (created_at);
