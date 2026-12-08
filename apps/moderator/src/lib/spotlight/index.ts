/** The landing pages the spotlight (Featured hero) serves; the main app's `LandingSpotlightSurface`. */
export const SPOTLIGHT_SURFACES = ['Models', 'Music'] as const;
export type SpotlightSurface = (typeof SPOTLIGHT_SURFACES)[number];

// The main app's limits (landing-spotlight.schema.ts), so the inputs refuse what it would refuse.
export const SPOTLIGHT_TITLE_MAX = 80;
export const SPOTLIGHT_HOOK_MAX = 160;
