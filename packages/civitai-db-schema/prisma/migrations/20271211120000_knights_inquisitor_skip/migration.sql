-- Idempotent: applied by hand, possibly more than once.
-- "KnightsInquisitorSkip": a moderator passing over an open inquisitor review on /play. The review stays open for the
-- other moderators; the one who skipped it is not served it again.
-- Order: apply this, then in the same window grant the Knights app's role (knights-app-grants.ts lists it):
--   SELECT, INSERT on "KnightsInquisitorSkip".
--   The moderator app's roles get access through default privileges; no grant is needed for them.
-- Then deploy Knights. Its /play reads the table: deploying it first breaks the inquisitor queue.
CREATE TABLE IF NOT EXISTS "KnightsInquisitorSkip" (
  "reviewId" INTEGER NOT NULL,
  "moderatorId" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "KnightsInquisitorSkip_pkey" PRIMARY KEY ("reviewId", "moderatorId")
);
