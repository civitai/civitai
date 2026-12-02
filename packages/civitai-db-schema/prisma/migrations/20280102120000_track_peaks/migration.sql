-- Music: a song's waveform peaks, computed once by the orchestrator and served to the player.
--
-- MANUAL APPLY: a human applies this per environment BEFORE the code that reads the column ships.
-- Additive: a column with a constant default is a catalog-only change, so "Track" is not rewritten.
-- Idempotent.
SET lock_timeout = '3s';

ALTER TABLE "Track" ADD COLUMN IF NOT EXISTS "peaks" SMALLINT[] NOT NULL DEFAULT '{}';
