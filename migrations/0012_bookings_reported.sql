-- How many times "✅ Užsiregistravau" under a digest really paused an active watch, per Europe/Vilnius day.
-- Aggregate count only: no chat id, no watch id. Nothing else records that someone reported a visit.
ALTER TABLE daily_stats ADD COLUMN bookings_reported INTEGER NOT NULL DEFAULT 0;
