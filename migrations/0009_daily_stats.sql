-- Usage totals per Europe/Vilnius calendar day (YYYY-MM-DD), for /stats. Aggregate counts only: no chat id,
-- no watch criteria, nothing that can identify a person. Kept indefinitely.
-- Not backfilled: users, watches and notified rows are deleted (/delete, expiry, gone chats) and runs is pruned,
-- so past totals cannot be derived exactly. Counting starts on the day this migration is applied.
CREATE TABLE daily_stats (
  day                TEXT PRIMARY KEY,
  new_users          INTEGER NOT NULL DEFAULT 0,
  watches_created    INTEGER NOT NULL DEFAULT 0,
  notifications_sent INTEGER NOT NULL DEFAULT 0
);
