-- Drops AuctionBase.ecosystem, replaced by `kind` and `addonKey`
-- (20280210120000_auction_base_kind). Its unique index goes with it.
--
-- NOT AUTO-APPLIED: a human runs this by hand, AFTER the deploy that reads `kind` and `addonKey` has
-- fully rolled out. A pod of the release before still selects `ecosystem`, and fails while the
-- column is missing.
--
-- ROLLBACK: add the column back and refill it from `kind` and `addonKey` (null for checkpoints,
-- 'Misc' for misc, else `addonKey`).

SET lock_timeout = '3s';

ALTER TABLE "AuctionBase" DROP COLUMN IF EXISTS "ecosystem";
