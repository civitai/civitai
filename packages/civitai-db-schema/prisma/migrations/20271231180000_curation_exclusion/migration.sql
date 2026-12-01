-- ============================================================
-- CurationExclusion: images kept out of a curation surface's candidate pool
-- ============================================================
-- NOT AUTO-APPLIED. Migrations in this repo are applied by hand (see CLAUDE.md -> Database).
-- A human runs this file against the main civitai database, dev first, then production.
--
-- APPLY IT BEFORE turning on the `curation-exclusion-auto-feature` flag. With the flag off nothing
-- reads or writes this table. The model is `@no-type`; every read and write is raw SQL in
-- `src/server/services/curation-exclusion.service.ts`.
--
-- WHAT IT HOLDS. One row per application. Append-only: an undo stamps "undoneAt" and keeps the row,
-- so the table is also the durable record of what was applied. No retention job touches it.
-- "imageId" has no foreign key on purpose: deleting an image must not erase the record.
--
-- Additive and idempotent (`IF NOT EXISTS`). A new, empty table: no backfill, no lock on any
-- existing table.
--
-- ROLLBACK: turn the flag off. Dropping the table is safe once the flag is off.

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

-- At most one active application per image per surface; the applier inserts with
-- ON CONFLICT DO NOTHING against it, and the candidate query's NOT EXISTS reads it.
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
