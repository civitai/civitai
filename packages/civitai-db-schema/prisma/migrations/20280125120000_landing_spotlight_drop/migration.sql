-- Spotlight v1 is retired: drops the LandingSpotlight table. Its rows were copied to
-- LandingSpotlightCard by 20280121120100_landing_spotlight_port_to_cards.
--
-- MANUAL APPLY, only after the code that no longer lists the table as an image use is deployed:
-- before that, the pending image-deletion check reads it. The "LandingSpotlightSurface" enum stays:
-- LandingSpotlightCard uses it.
DROP TABLE IF EXISTS "LandingSpotlight";
