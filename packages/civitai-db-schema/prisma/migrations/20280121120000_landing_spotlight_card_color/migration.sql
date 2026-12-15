-- Spotlight v2: each card's panel colour on the landing Stage (a Mantine theme colour name, checked
-- in code against SPOTLIGHT_COLORS). Existing cards take the default, indigo.
--
-- MANUAL APPLY, after 20280117120000_landing_spotlight_card and before the code that selects
-- "color" deploys: until then the card read fails open and the landing shows no hero.
ALTER TABLE "LandingSpotlightCard"
  ADD COLUMN IF NOT EXISTS "color" TEXT NOT NULL DEFAULT 'indigo';
