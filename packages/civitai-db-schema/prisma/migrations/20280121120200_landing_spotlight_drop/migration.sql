-- Spotlight v1 is retired: drops the LandingSpotlight table. Its rows were copied to
-- LandingSpotlightCard by 20280121120100_landing_spotlight_port_to_cards.
--
-- MANUAL APPLY, only after spotlight v2 is live in prod and the port has been checked there. Ship it
-- together with the PR that removes the "LandingSpotlight" model from schema.full.prisma and its
-- entries in content-deletion.db.ts and personal-data-export/registry.ts. The
-- "LandingSpotlightSurface" enum stays: LandingSpotlightCard uses it.
DROP TABLE IF EXISTS "LandingSpotlight";
