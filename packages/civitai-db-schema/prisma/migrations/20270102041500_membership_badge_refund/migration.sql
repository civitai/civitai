-- MembershipBadgeRefund: card membership periods whose payment was fully refunded.
--
-- NOT AUTO-APPLIED: run by hand, dev first, then production. Apply it, and read it back, BEFORE the
-- release that carries the code: badge delivery and the refund webhook both use the table.
--
-- Badge delivery skips a (subscriptionId, periodStart) listed here, and the nightly delivery job
-- deletes "cosmeticIds" again when they were obtained before "createdAt".
--
-- Additive and idempotent. A new, empty table: no backfill, no lock on any existing table.
-- ROLLBACK: revert the code first, then the table can be dropped.

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "MembershipBadgeRefund" (
  "invoiceId" TEXT NOT NULL,
  -- No foreign key to "User": adding one locks "User" while it validates.
  "userId" INTEGER NOT NULL,
  "subscriptionId" TEXT NOT NULL,
  "periodStart" TIMESTAMP(3) NOT NULL,
  "cosmeticIds" INTEGER[],
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MembershipBadgeRefund_pkey" PRIMARY KEY ("invoiceId")
);

CREATE INDEX IF NOT EXISTS "MembershipBadgeRefund_subscriptionId_periodStart_idx"
  ON "MembershipBadgeRefund" ("subscriptionId", "periodStart");
CREATE INDEX IF NOT EXISTS "MembershipBadgeRefund_userId_idx" ON "MembershipBadgeRefund" ("userId");

-- VERIFY. `IF NOT EXISTS` reports success either way. Must return six rows:
-- invoiceId text NO, userId integer NO, subscriptionId text NO,
-- periodStart timestamp without time zone NO, cosmeticIds ARRAY YES,
-- createdAt timestamp without time zone NO.
--
--   SELECT column_name, data_type, is_nullable
--   FROM information_schema.columns
--   WHERE table_name = 'MembershipBadgeRefund'
--   ORDER BY ordinal_position;
