-- Music: the orchestrator's musicTagging output for a song (Discogs genres and styles with scores),
-- from which its genre is suggested and its first tags are filled.
--
-- MANUAL APPLY: a human applies this per environment BEFORE the code that reads the column ships.
-- Additive: a nullable column with no default is a catalog-only change, so "Track" is not rewritten.
SET lock_timeout = '3s';

ALTER TABLE "Track" ADD COLUMN IF NOT EXISTS "musicTags" JSONB;
