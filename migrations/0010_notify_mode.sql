-- How a watch follows up after its first digest.
-- 'earlier': only slots earlier than frontier_at (the original behaviour, kept for every existing watch).
-- 'any': any slot within the until date that was never sent (set by "Netinka – ieškoti toliau").
-- Both modes never send the same slot twice (notified table).
ALTER TABLE watches ADD COLUMN notify_mode TEXT NOT NULL DEFAULT 'earlier' CHECK (notify_mode IN ('earlier', 'any'));
