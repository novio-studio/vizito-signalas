-- Full-window coverage and per-watch start date.
--
-- summary_groups (earliest time + count per institution × service) is replaced by a cache that covers each
-- query's whole date window. It is kept here because migrations run before the deploy and the Worker still
-- running then uses it; nothing reads it afterwards, and a later migration drops it.

-- One row per summary entry of a query (institution × service × visit method × payment × referral × doctor).
CREATE TABLE search_entries (
  query_key     TEXT    NOT NULL,
  -- "org:service:method:fund:referral:practitioner"
  entry_key     TEXT    NOT NULL,
  -- The latest summary entry as returned by the portal (names, codes, ids for the calendar calls).
  entry_json    TEXT    NOT NULL,
  earliest_time INTEGER NOT NULL,
  slot_count    INTEGER NOT NULL,
  -- Days with free slots from the last calendar call, as JSON [[day, newBefore], ...] (day = Vilnius midnight,
  -- epoch ms). newBefore > 0: when that day is fetched for the first time, its slots earlier than newBefore are
  -- new (the day was published after the previous calendar call). NULL = calendar not fetched yet.
  dates_json    TEXT,
  dates_at      INTEGER,
  -- The window (epoch ms, inclusive) the calendar covered.
  window_left   INTEGER,
  window_right  INTEGER,
  -- Slots in the window on days without a search_dates row, as of the last complete check. NULL = unknown.
  uncached      INTEGER,
  PRIMARY KEY (query_key, entry_key)
);

-- The slots of one day of one entry, as last fetched.
CREATE TABLE search_dates (
  query_key  TEXT    NOT NULL,
  entry_key  TEXT    NOT NULL,
  -- Vilnius midnight of the day, epoch ms.
  day        INTEGER NOT NULL,
  -- JSON [{ id, t, p, d, f, r, n }]: slot id, time, doctor id and name, fund and referral codes, and n = when the
  -- slot was first seen as newly appeared (epoch ms; 0 = it was already there when its day was first fetched).
  slots_json TEXT    NOT NULL,
  slot_count INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (query_key, entry_key, day)
);

-- The window of the query's last successful summary: an entry that is new within it was published since.
ALTER TABLE search_runs ADD COLUMN window_left INTEGER;
ALTER TABLE search_runs ADD COLUMN window_right INTEGER;

-- First day (YYYY-MM-DD, Europe/Vilnius) the person can go to a visit. NULL = from now. Not part of query_key.
ALTER TABLE watches ADD COLUMN start_date TEXT;
-- Epoch ms when "Netinka – ieškoti toliau" switched the watch to notify_mode 'any': only slots that newly
-- appeared after this are sent. NULL for 'earlier' watches.
ALTER TABLE watches ADD COLUMN any_since INTEGER;
