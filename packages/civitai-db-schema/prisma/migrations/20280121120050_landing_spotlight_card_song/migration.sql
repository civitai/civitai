-- Spotlight v2: a Music card may name a song (an audio image); the /music hero shows a play button for
-- it. Deleting the song image clears the column.
--
-- MANUAL APPLY, after 20280121120000_landing_spotlight_card_color and before
-- 20280121120100_landing_spotlight_port_to_cards (which fills it) and the code that selects it:
-- until then the card read fails open and the landing shows no hero.
ALTER TABLE "LandingSpotlightCard"
  ADD COLUMN IF NOT EXISTS "songImageId" INTEGER;

DO $$ BEGIN
  ALTER TABLE "LandingSpotlightCard"
    ADD CONSTRAINT "LandingSpotlightCard_songImageId_fkey" FOREIGN KEY ("songImageId")
    REFERENCES "Image"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
