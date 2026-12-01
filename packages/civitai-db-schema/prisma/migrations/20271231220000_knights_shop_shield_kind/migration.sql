-- Apply MANUALLY, per environment, before deploying the Knights release that sells shields: the old CHECK rejects
-- kind = 'shield'. Re-runnable. The catalog table is small, so re-checking the constraint under its lock is brief.

BEGIN;

ALTER TABLE "KnightsShopItem" DROP CONSTRAINT IF EXISTS "KnightsShopItem_kind_check";
ALTER TABLE "KnightsShopItem" ADD CONSTRAINT "KnightsShopItem_kind_check" CHECK (
  ("kind" = 'buzz_pack' AND "buzz" > 0 AND "cosmeticId" IS NULL AND "tier" IS NULL)
  OR ("kind" = 'cosmetic' AND "cosmeticId" IS NOT NULL AND "buzz" IS NULL AND "tier" IS NULL)
  OR ("kind" = 'membership' AND "tier" IN ('bronze', 'silver', 'gold') AND "days" > 0 AND "buzz" IS NULL AND "cosmeticId" IS NULL)
  OR ("kind" = 'shield' AND "buzz" IS NULL AND "cosmeticId" IS NULL AND "tier" IS NULL AND "days" IS NULL)
);

COMMIT;
