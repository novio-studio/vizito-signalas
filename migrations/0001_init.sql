-- Timestamps are epoch milliseconds (UTC). Calendar dates are YYYY-MM-DD in Europe/Vilnius.

CREATE TABLE users (
  chat_id    INTEGER PRIMARY KEY,
  created_at INTEGER NOT NULL,
  is_admin   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE watches (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id         INTEGER NOT NULL REFERENCES users(chat_id) ON DELETE CASCADE,
  criteria_json   TEXT    NOT NULL,
  query_key       TEXT    NOT NULL,
  until_date      TEXT,
  status          TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  created_at      INTEGER NOT NULL,
  last_checked_at INTEGER,
  last_status     TEXT,
  last_error      TEXT
);
CREATE INDEX watches_status_query ON watches(status, query_key);
CREATE INDEX watches_chat ON watches(chat_id);

-- One row per distinct IPR summary query, shared by all watches with that query_key.
CREATE TABLE search_runs (
  query_key            TEXT PRIMARY KEY,
  last_run_at          INTEGER,
  last_status          TEXT,
  last_error           TEXT,
  earliest_time        INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  alert_sent           INTEGER NOT NULL DEFAULT 0,
  backoff_until        INTEGER
);

CREATE TABLE notified (
  watch_id       INTEGER NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  appointment_id TEXT    NOT NULL,
  notified_at    INTEGER NOT NULL,
  PRIMARY KEY (watch_id, appointment_id)
);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
