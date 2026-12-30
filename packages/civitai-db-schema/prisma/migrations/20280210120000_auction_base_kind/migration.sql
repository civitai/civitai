-- AuctionBase says what each auction takes in `kind`, and an add-on auction's key in `addonKey`,
-- in place of the `ecosystem` column (null for featured checkpoints, 'Misc', else the key).
--
-- NOT AUTO-APPLIED: a human runs this by hand, BEFORE the deploy that reads the new columns. The
-- release before it never reads them, and no app code inserts AuctionBase rows, so it can run any
-- time ahead of that deploy.
-- Re-running it is safe until `ecosystem` is dropped after the deploy
-- (20280210130000_auction_base_drop_ecosystem).
--
-- ROLLBACK: drop the index, the two columns and the type.

SET lock_timeout = '3s';

DO $$ BEGIN
  CREATE TYPE "AuctionBaseKind" AS ENUM ('addons', 'misc', 'checkpoints');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "AuctionBase"
  ADD COLUMN IF NOT EXISTS "kind" "AuctionBaseKind",
  ADD COLUMN IF NOT EXISTS "addonKey" TEXT;

UPDATE "AuctionBase"
SET "kind" = CASE
      WHEN "ecosystem" IS NULL THEN 'checkpoints'::"AuctionBaseKind"
      WHEN "ecosystem" = 'Misc' THEN 'misc'::"AuctionBaseKind"
      ELSE 'addons'::"AuctionBaseKind"
    END,
    "addonKey" = CASE WHEN "ecosystem" IS NULL OR "ecosystem" = 'Misc' THEN NULL ELSE "ecosystem" END
WHERE "kind" IS NULL;

ALTER TABLE "AuctionBase" ALTER COLUMN "kind" SET NOT NULL;

-- NULLS NOT DISTINCT: the misc and checkpoints auctions have no key, and stay one per type.
CREATE UNIQUE INDEX IF NOT EXISTS "AuctionBase_type_kind_addonKey_key"
  ON "AuctionBase" ("type", "kind", "addonKey") NULLS NOT DISTINCT;
