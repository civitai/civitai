-- Every image's pHash, so a statement over one image finds its pHash twins by probe: label_store.v3_image_held's
-- twin and reported-url legs (heldPHashTwinProbeSql, reportListedUrlSql with probe). Without it those legs read the
-- whole of "Image" per call, so 20280108120200 refuses to apply until this index is valid.
--
-- A large build on "Image": apply MANUALLY, per environment, in its own window, after 20280108120000 and before
-- 20280108120200. CONCURRENTLY: run it outside a transaction. IF NOT EXISTS also skips an INVALID index left by an
-- interrupted build; after applying, check pg_index.indisvalid, and if false, DROP INDEX CONCURRENTLY and run it again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Image_pHash_idx"
  ON "Image" ("pHash")
  WHERE "pHash" IS NOT NULL;
