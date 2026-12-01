-- ============================================================
-- CurationExclusion: images kept out of a curation surface's candidate pool
-- ============================================================
-- NOT AUTO-APPLIED. Migrations in this repo are applied by hand (see CLAUDE.md -> Database).
-- A human runs this file against the main civitai database, dev first, then production.
--
-- APPLY IT, AND READ IT BACK, BEFORE THE RELEASE THAT CARRIES THE CODE. Each auto-feature run reads
-- this table unless `curation-exclusion-auto-feature` is explicitly false, and an unreadable flag
-- is not false, so a missing table would stop featuring. The model is `@no-type`; every read and
-- write is raw SQL in `src/server/services/curation-exclusion.service.ts`.
--
-- WHAT IT HOLDS. One row per application. Append-only: an undo stamps "undoneAt" and keeps the row,
-- so the table is also the durable record of what was applied; keep it out of any retention job.
-- "imageId" has no foreign key on purpose: deleting an image must not erase the record.
--
-- Additive and idempotent (`IF NOT EXISTS`). A new, empty table: no backfill, no lock on any
-- existing table.
--
-- ROLLBACK: make the flag read false (delete its rollouts, then disable it), then revert the code. Keep the table: it is the record of what was
-- applied.

SET lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS "CurationExclusion" (
  "id"        SERIAL         NOT NULL,
  "surface"   TEXT           NOT NULL,
  "imageId"   INTEGER        NOT NULL,
  "policy"    TEXT           NOT NULL,
  "appliedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "undoneAt"  TIMESTAMPTZ(6),
  CONSTRAINT "CurationExclusion_pkey" PRIMARY KEY ("id")
);

-- At most one active application per image per surface. Also serves the auto-feature run's lookup
-- of active exclusions by (surface, imageId).
CREATE UNIQUE INDEX IF NOT EXISTS "CurationExclusion_active_key"
  ON "CurationExclusion" ("surface", "imageId") WHERE "undoneAt" IS NULL;

-- VERIFY THE SCHEMA. `IF NOT EXISTS` reports success either way. Must return exactly six rows:
-- id integer NO, surface text NO, imageId integer NO, policy text NO,
-- appliedAt timestamp with time zone NO, undoneAt timestamp with time zone YES.
--
--   SELECT column_name, data_type, is_nullable
--   FROM information_schema.columns
--   WHERE table_name = 'CurationExclusion'
--   ORDER BY ordinal_position;
--
-- And two indexes, CurationExclusion_active_key and CurationExclusion_pkey:
--
--   SELECT indexname FROM pg_indexes WHERE tablename = 'CurationExclusion' ORDER BY indexname;
--
-- And the app's database role can read it (the auto-feature job SELECTs it every run; without the
-- privilege featuring stops). Must return true; substitute the role the app connects as:
--
--   SELECT has_table_privilege('<app role>', '"CurationExclusion"', 'SELECT');
