-- Lets the Knights gold shop sell a shield: a `shield` item carries no Buzz, cosmetic, membership tier or length. A bought
-- shield is added to "KnightsPlayer".shields under the player's rank cap (apps/knights `shieldCapFor`).
--
-- Apply MANUALLY, per environment, before deploying the Knights release that sells shields. Re-runnable. The table holds a
-- few dozen catalog rows, so re-checking the constraint under its lock is instant.

BEGIN;

ALTER TABLE "KnightsShopItem" DROP CONSTRAINT IF EXISTS "KnightsShopItem_kind_check";
ALTER TABLE "KnightsShopItem" ADD CONSTRAINT "KnightsShopItem_kind_check" CHECK (
  ("kind" = 'buzz_pack' AND "buzz" > 0 AND "cosmeticId" IS NULL AND "tier" IS NULL)
  OR ("kind" = 'cosmetic' AND "cosmeticId" IS NOT NULL AND "buzz" IS NULL AND "tier" IS NULL)
  OR ("kind" = 'membership' AND "tier" IN ('bronze', 'silver', 'gold') AND "days" > 0 AND "buzz" IS NULL AND "cosmeticId" IS NULL)
  OR ("kind" = 'shield' AND "buzz" IS NULL AND "cosmeticId" IS NULL AND "tier" IS NULL AND "days" IS NULL)
);

COMMIT;
