-- Epoch ms when the user accepted the privacy policy (needed before creating or extending a watch). NULL = not yet.
ALTER TABLE users ADD COLUMN consented_at INTEGER;
