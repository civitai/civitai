-- Landing spotlight: hand-picked items at the top of a landing page (the Models hero; Music later).
--
-- MANUAL APPLY: a human applies this per environment BEFORE the `models-landing` Flipt key turns on
-- for anyone. The code that reads it is safe to ship first: with the flag off the landing never
-- queries the table, and with it on a missing table fails open to an empty hero. The moderator
-- routes (and mod-actions spotlight.mjs) are not flag-gated and fail until it is applied. Additive: one new enum type, one
-- new table. Idempotent.
DO $$
BEGIN
  CREATE TYPE "LandingSpotlightSurface" AS ENUM ('Models', 'Music');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "LandingSpotlight" (
  "id"             SERIAL NOT NULL,
  "surface"        "LandingSpotlightSurface" NOT NULL DEFAULT 'Models',
  "position"       INTEGER NOT NULL,
  "title"          TEXT NOT NULL,
  "hook"           TEXT,
  "coverImageId"   INTEGER,
  "modelId"        INTEGER NOT NULL,
  "modelVersionId" INTEGER,
  "articleId"      INTEGER,
  "isLaunch"       BOOLEAN NOT NULL DEFAULT false,
  "enabled"        BOOLEAN NOT NULL DEFAULT false,
  "createdById"    INTEGER,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LandingSpotlight_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LandingSpotlight_coverImageId_fkey" FOREIGN KEY ("coverImageId")
    REFERENCES "Image"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "LandingSpotlight_modelId_fkey" FOREIGN KEY ("modelId")
    REFERENCES "Model"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "LandingSpotlight_modelVersionId_fkey" FOREIGN KEY ("modelVersionId")
    REFERENCES "ModelVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "LandingSpotlight_articleId_fkey" FOREIGN KEY ("articleId")
    REFERENCES "Article"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "LandingSpotlight_createdById_fkey" FOREIGN KEY ("createdById")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "LandingSpotlight_surface_position_idx"
  ON "LandingSpotlight" ("surface", "position");
