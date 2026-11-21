-- Small reference lists (municipalities, professions) as fetched JSON; refreshed when older than 24 h.
-- The 'institutions' row only records when the institutions table was last refreshed.
CREATE TABLE ref_cache (
  key        TEXT PRIMARY KEY,
  json       TEXT    NOT NULL,
  fetched_at INTEGER NOT NULL
);

-- Compact copy of the public institutions list, refreshed by the scheduled handler at most once per 24 h.
CREATE TABLE institutions (
  id              INTEGER PRIMARY KEY,
  name            TEXT    NOT NULL,
  address         TEXT,
  municipality_id INTEGER NOT NULL
);
CREATE INDEX institutions_municipality ON institutions(municipality_id);

-- One in-progress "new watch" wizard per chat. Older than 1 h = expired.
CREATE TABLE wizard_state (
  chat_id    INTEGER PRIMARY KEY,
  step       TEXT    NOT NULL,
  data_json  TEXT    NOT NULL,
  message_id INTEGER,
  updated_at INTEGER NOT NULL
);
