const NAMES: Record<string, string> = {
  PG: 'Safe for all',
  'PG-13': 'Suggestive',
  R: 'Mature',
  X: 'Explicit',
  XXX: 'Hardcore',
  Blocked: 'Not allowed',
};

/** The short name shown above a level's description in the rating guide, keyed by the level's label. */
export const levelName = (label: string): string | null => NAMES[label] ?? null;

/**
 * Edge cases players asked about, at the level the moderation lead ruled (2026-11-20), keyed by the level's label. Knights
 * only: the shared level descriptions also show on the main site's settings and rating pickers.
 */
const CASES: Record<string, string[]> = {
  PG: ["A man's bare chest when he isn't posing or sexualized"],
  'PG-13': ['Visible underwear or thong straps'],
  R: ['A bare butt seen from behind'],
  XXX: ['Lactation'],
};

/** The edge cases listed under a level in the rating guide; none for a level without any. */
export const levelCases = (label: string): string[] => CASES[label] ?? [];

/** The prohibited-content list in the main site's Terms of Service, for the Blocked entry. */
export const prohibitedContentUrl = (civitaiUrl: string) =>
  `${civitaiUrl}/content/tos#tos-prohibited-content`;
