-- Watch expiry, blocked-user log and per-chat rate limits.
--
-- watches.status gains 'expired'. SQLite cannot change a CHECK constraint, so the table is rebuilt.
-- notified (which references watches) is parked in a plain copy first, so dropping the old table
-- cannot cascade-delete its rows, and is recreated afterwards.

CREATE TABLE watches_new (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id            INTEGER NOT NULL REFERENCES users(chat_id) ON DELETE CASCADE,
  criteria_json      TEXT    NOT NULL,
  query_key          TEXT    NOT NULL,
  until_date         TEXT,
  status             TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'expired')),
  created_at         INTEGER NOT NULL,
  last_checked_at    INTEGER,
  last_status        TEXT,
  last_error         TEXT,
  frontier_at        TEXT,
  -- Epoch ms when the watch expired; NULL unless status = 'expired'.
  expired_at         INTEGER,
  -- 1 once the "watch ended" message was delivered (or given up on).
  expiry_notice_sent INTEGER NOT NULL DEFAULT 0
);
INSERT INTO watches_new (id, chat_id, criteria_json, query_key, until_date, status, created_at, last_checked_at, last_status, last_error, frontier_at)
  SELECT id, chat_id, criteria_json, query_key, until_date, status, created_at, last_checked_at, last_status, last_error, frontier_at FROM watches;

CREATE TABLE notified_copy (watch_id INTEGER NOT NULL, appointment_id TEXT NOT NULL, notified_at INTEGER NOT NULL);
INSERT INTO notified_copy SELECT watch_id, appointment_id, notified_at FROM notified;
DROP TABLE notified;

DROP TABLE watches;
ALTER TABLE watches_new RENAME TO watches;
CREATE INDEX watches_status_query ON watches(status, query_key);
CREATE INDEX watches_chat ON watches(chat_id);
CREATE INDEX watches_expired ON watches(status, expired_at);

CREATE TABLE notified (
  watch_id       INTEGER NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  appointment_id TEXT    NOT NULL,
  notified_at    INTEGER NOT NULL,
  PRIMARY KEY (watch_id, appointment_id)
);
INSERT INTO notified SELECT watch_id, appointment_id, notified_at FROM notified_copy;
DROP TABLE notified_copy;

-- Users removed because Telegram said the chat is gone (bot blocked, account deleted, chat not found).
-- No chat id is kept: only when and why, for /stats. Rows older than 30 days are pruned.
CREATE TABLE removed_users (
  removed_at INTEGER NOT NULL,
  reason     TEXT    NOT NULL
);
CREATE INDEX removed_users_at ON removed_users(removed_at);

-- Per-chat update counter (fixed 60 s window) and the last callback, for double-tap detection.
CREATE TABLE chat_limits (
  chat_id        INTEGER PRIMARY KEY,
  window_start   INTEGER NOT NULL,
  count          INTEGER NOT NULL,
  warned_at      INTEGER,
  last_cb_key    TEXT,
  last_cb_at     INTEGER
);
