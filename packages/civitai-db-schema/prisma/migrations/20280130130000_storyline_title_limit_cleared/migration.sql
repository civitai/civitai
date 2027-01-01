-- MANUAL APPLY: a human applies this per environment, BEFORE the code that reads the column ships.
-- Additive: one nullable column, no table rewrite.
SET lock_timeout = '3s';

ALTER TABLE "Storyline" ADD COLUMN "titleLimitClearedTextHash" TEXT;
