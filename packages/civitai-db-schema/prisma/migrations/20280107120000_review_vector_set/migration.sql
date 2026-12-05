-- The moderation review vector set (event-engine's review-set process). New, empty tables: no lock
-- on any existing table.

CREATE TABLE IF NOT EXISTS "ReviewVector" (
  "imageId" INTEGER PRIMARY KEY,
  "userId" INTEGER NOT NULL,
  "lane" TEXT NOT NULL,
  "enqueuedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "vector" REAL[],
  "embeddedAt" TIMESTAMPTZ(3),
  "expiresAt" TIMESTAMPTZ(3),
  "orchBlobKey" TEXT,
  "skipReason" TEXT,
  "skippedAt" TIMESTAMPTZ(3),
  CONSTRAINT "ReviewVector_lane_check" CHECK ("lane" IN ('open', 'blocked')),
  CONSTRAINT "ReviewVector_blocked_no_vector_check" CHECK ("lane" = 'open' OR "vector" IS NULL)
);

CREATE INDEX IF NOT EXISTS "ReviewVector_userId_idx" ON "ReviewVector" ("userId");

CREATE TABLE IF NOT EXISTS "ReviewVectorBlobDeletion" (
  "key" TEXT PRIMARY KEY,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "state" TEXT NOT NULL DEFAULT 'pending',
  "checkedAt" TIMESTAMPTZ(3),
  CONSTRAINT "ReviewVectorBlobDeletion_state_check"
    CHECK ("state" IN ('pending', 'never-visible', 'aged-out'))
);

CREATE TABLE IF NOT EXISTS "ReviewVectorDay" (
  "day" DATE PRIMARY KEY,
  "counts" JSONB NOT NULL DEFAULT '{}',
  "lastEventAt" TIMESTAMPTZ(3),
  "topicOffset" BIGINT,
  "sweepCompletedAt" TIMESTAMPTZ(3),
  "proofAt" TIMESTAMPTZ(3),
  "proofFailures" TEXT[] NOT NULL DEFAULT '{}'
);
