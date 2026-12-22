-- 0002_mute_interaction.sql —— 互动病历（按钮会诊）：会话表 + 参与记录表
--
-- 设计要点：
-- 1) mute_sessions 一条 = 一条“门诊病历”（一次禁言）。status 三态：
--    active（住院中）/ discharged（被点“申请出院”提前出院）/ closed（被新病历顶掉、或消息未能发出）。
--    base_text 存病历原始 HTML，每次点击只做“原文 + 名单行”重渲染，避免反复叠加漂移。
-- 2) mute_actions 主键 (session_id, user_id)：天然保证“每个用户每张病历只能参与一次”，
--    并发点击靠 INSERT OR IGNORE 的 changes 判定输赢，不需要应用层加锁。
-- 3) 时间戳一律 unix 秒（与 existing 代码 unixSeconds 同口径）。

CREATE TABLE IF NOT EXISTS mute_sessions (
  session_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id           INTEGER NOT NULL,               -- 群 ID（违规发生地）
  user_id           INTEGER NOT NULL,               -- 患者 user id
  notice_chat_id    INTEGER NOT NULL DEFAULT 0,     -- 病历消息所在群（与 chat_id 一致，单独留存以便发起编辑）
  notice_message_id INTEGER NOT NULL DEFAULT 0,     -- sendMessage 成功后回填；0 表示尚未绑定
  base_text         TEXT    NOT NULL,               -- 病历原始 HTML 文本
  until_ts          INTEGER NOT NULL,               -- 当前解禁时刻（点“加大药量/申请出院”会更新）
  status            TEXT    NOT NULL DEFAULT 'active',
  created_at        INTEGER NOT NULL DEFAULT 0,
  closed_at         INTEGER NOT NULL DEFAULT 0      -- 出院/关闭的时刻；0 表示仍在住院
);

-- 同群同患者查“还在住院的旧病历”：新病历产生时要把它们全部关闭。
CREATE INDEX IF NOT EXISTS idx_mute_sessions_target ON mute_sessions (chat_id, user_id, status);

CREATE TABLE IF NOT EXISTS mute_actions (
  session_id     INTEGER NOT NULL,                  -- 关联 mute_sessions.session_id
  user_id        INTEGER NOT NULL,                  -- 参与会诊的群成员
  action         TEXT    NOT NULL,                  -- 'dose'（加大药量）| 'discharge'（申请出院）
  user_name      TEXT,                              -- 显示名快照（渲染名单用，未转义）
  username       TEXT,                              -- @username 快照（可空串）
  until_ts_after INTEGER NOT NULL DEFAULT 0,        -- 本次动作后的 until_ts 快照（0 = 立即解禁）
  created_at     INTEGER NOT NULL DEFAULT 0,        -- 点击时刻（名单按它排序）
  PRIMARY KEY (session_id, user_id)
);

-- 渲染名单时按 (session_id, action) 取，走索引避免扫全表。
CREATE INDEX IF NOT EXISTS idx_mute_actions_session ON mute_actions (session_id, action);
