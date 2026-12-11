-- Spotlight v2: plain hero cards (title, hook, own cover, optional link and buttons, colour badges),
-- shown on /models and /music instead of LandingSpotlight while the `landing-spotlight-cards` Flipt
-- key is on.
--
-- MANUAL APPLY, after the code that reads it deploys. Until then the landing reads no cards and keeps
-- showing LandingSpotlight, and the moderator card routes report the table as not created yet.
-- Reuses the "LandingSpotlightSurface" enum from 20280107120000_landing_spotlight.
CREATE TABLE IF NOT EXISTS "LandingSpotlightCard" (
  "id"           SERIAL NOT NULL,
  "surface"      "LandingSpotlightSurface" NOT NULL,
  "position"     INTEGER NOT NULL,
  "title"        TEXT NOT NULL,
  "hook"         TEXT,
  "coverImageId" INTEGER,
  "href"         TEXT,
  "buttons"      JSONB NOT NULL DEFAULT '[]',
  "badges"       JSONB NOT NULL DEFAULT '[]',
  "enabled"      BOOLEAN NOT NULL DEFAULT false,
  "createdById"  INTEGER,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LandingSpotlightCard_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LandingSpotlightCard_coverImageId_fkey" FOREIGN KEY ("coverImageId")
    REFERENCES "Image"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "LandingSpotlightCard_createdById_fkey" FOREIGN KEY ("createdById")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "LandingSpotlightCard_surface_enabled_position_idx"
  ON "LandingSpotlightCard" ("surface", "enabled", "position");
