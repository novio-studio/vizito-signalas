-- Per summary group (query_key + institution + service): what the last run saw, and when its calendar and
-- slots were last fetched. A group whose earliest time and slot count did not change, and whose details
-- were fetched less than an hour ago, skips the calendar/slot calls.
CREATE TABLE summary_groups (
  query_key             TEXT    NOT NULL,
  organization_id       TEXT    NOT NULL,
  healthcare_service_id TEXT    NOT NULL,
  earliest_time         INTEGER NOT NULL,
  period_times_count    INTEGER NOT NULL,
  -- Epoch ms of the last calendar/slot fetch for this group; NULL = never.
  details_at            INTEGER,
  PRIMARY KEY (query_key, organization_id, healthcare_service_id)
);

-- Age (ms) of the oldest active query group's last check, measured at the end of the run. NULL for skipped runs.
ALTER TABLE runs ADD COLUMN oldest_age_ms INTEGER;
