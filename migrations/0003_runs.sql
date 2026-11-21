-- One row per scheduled check run (the check_run log line). Only the latest 200 rows are kept.
CREATE TABLE runs (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at         INTEGER NOT NULL,
  skipped            TEXT,
  groups_checked     INTEGER NOT NULL,
  groups_deferred    INTEGER NOT NULL,
  subrequests        INTEGER NOT NULL,
  notifications_sent INTEGER NOT NULL,
  duration_ms        INTEGER NOT NULL
);
CREATE INDEX runs_started ON runs(started_at);
