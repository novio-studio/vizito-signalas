-- Slot availability history: when free slots appear and disappear, per institution × profession.
-- Public timetable facts only: no user, chat, email or watch ids. Filled from the day rows the check run already
-- fetches (no extra requests), so it covers only query groups somebody watches.

-- One row per slot ever seen.
CREATE TABLE slot_history (
  organization_id INTEGER NOT NULL,
  profession_code INTEGER NOT NULL DEFAULT 0,  -- from the query's criteria; 0 = doctor-search query without one
  practitioner_id TEXT    NOT NULL DEFAULT '', -- '' = no doctor on the slot
  service_id      TEXT    NOT NULL,            -- healthcareServiceId
  slot_at         INTEGER NOT NULL,            -- appointment time, epoch ms
  first_seen_at   INTEGER NOT NULL,
  baseline        INTEGER NOT NULL DEFAULT 0,  -- 1 = already there when its day was first fetched
  gone_at         INTEGER,                     -- NULL = still free, or no longer observed
  PRIMARY KEY (organization_id, profession_code, practitioner_id, service_id, slot_at)
) WITHOUT ROWID;
CREATE INDEX slot_history_seen ON slot_history(first_seen_at);

-- Daily rollup per Europe/Vilnius day × institution × profession.
CREATE TABLE slot_history_daily (
  day                 TEXT    NOT NULL,  -- YYYY-MM-DD
  organization_id     INTEGER NOT NULL,
  profession_code     INTEGER NOT NULL,
  new_slots           INTEGER NOT NULL,  -- appeared that day (baseline rows excluded)
  gone_slots          INTEGER NOT NULL,
  median_free_minutes INTEGER,           -- over slots that appeared AND went that day; NULL if none
  earliest_slot_day   TEXT,              -- earliest slot date seen free that day
  PRIMARY KEY (day, organization_id, profession_code)
) WITHOUT ROWID;
