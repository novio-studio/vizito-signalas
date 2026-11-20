-- Latest slot time (ISO 8601, UTC) included in the last successful digest for a watch.
-- Later runs only notify about slots strictly earlier than this. NULL = nothing sent yet.
ALTER TABLE watches ADD COLUMN frontier_at TEXT;
