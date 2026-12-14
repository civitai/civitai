-- Recipe runner: per relay URN, the highest origin-signature `seq` accepted and its `rev`, so a
-- replayed older record is refused after a restart and on every pod.
--
-- MANUAL APPLY: a human applies this per environment BEFORE the recipe runner's flag turns on. The
-- code that writes it is safe to ship first: until the table exists every guarded read is
-- incomplete, so the runner acts on nothing. Additive: one new table, no foreign keys. Idempotent.
CREATE TABLE IF NOT EXISTS "RecipeRunSeq" (
  "urn"       TEXT NOT NULL,
  "seq"       DECIMAL(40, 0) NOT NULL,
  "rev"       TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RecipeRunSeq_pkey" PRIMARY KEY ("urn")
);
