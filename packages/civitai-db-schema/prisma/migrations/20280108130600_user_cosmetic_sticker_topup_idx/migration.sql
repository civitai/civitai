-- Sticker top-up holdings by sticker, so a withdrawn-sticker refund and its retry sweep find the
-- holders of one sticker's top-ups without reading all of "UserCosmetic" (its only other index leads
-- with "userId"). Tiny: one row per buyer who has topped up a sticker.
--
-- Apply MANUALLY, per environment. CONCURRENTLY: run it outside a transaction (psql -f, never -1).
-- IF NOT EXISTS also skips an INVALID index left by an interrupted build; after applying, check
-- pg_index.indisvalid, and if false, DROP INDEX CONCURRENTLY and run it again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "UserCosmetic_sticker_topup_idx"
  ON "UserCosmetic" ("cosmeticId")
  WHERE "claimKey" = 'sticker-topup';
