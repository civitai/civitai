-- heldPHashTwinSql reads the pHashes of images whose block names CSAM, whatever their ingestion; without this,
-- that leg reads the whole of "Image". Apply BEFORE 20271231210100_label_store_held_twin_index.
-- CONCURRENTLY: run outside a transaction.
-- IF NOT EXISTS also skips an INVALID index left by an interrupted build; after applying, check
-- pg_index.indisvalid, and if false, DROP INDEX CONCURRENTLY and run this again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Image_csam_blockedFor_pHash_idx"
  ON "Image" ("pHash")
  WHERE "blockedFor" ILIKE '%csam%' AND "pHash" IS NOT NULL;
