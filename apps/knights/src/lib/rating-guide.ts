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
 * Examples shown in each level's popover in the rating guide, keyed by the level's label. Knights only: the shared level
 * descriptions also show on the main site's settings and rating pickers.
 */
const EXAMPLES: Record<string, string[]> = {
  PG: [
    'Everyday scenes, portraits and landscapes with people fully clothed',
    'Bare skin in a non-sexual pose, like a bare back, shoulders or legs',
    'An exposed midriff, not sexualized',
  ],
  'PG-13': [
    'Revealing clothing, like low-cut tops or short skirts',
    'Small bulges, or a subtle nipple outline through clothing',
    'Visible underwear or thong straps',
    'Light gore and non-graphic violence',
  ],
  R: [
    'Bikinis, one-piece swimsuits or leotards',
    'Lingerie worn as the outfit',
    'Partial nudity, with nipples and genitals covered',
    'A bare butt seen from behind, with no genitals or anus visible',
    'Big bulges',
    'Suggestive poses without nudity',
    'Graphic violence',
  ],
  X: [
    'Full nudity or visible genitals',
    'Sex toys shown but not in use',
    'Adult settings, like a strip club',
  ],
  XXX: [
    'Sexual acts and masturbation, including a sex toy in use',
    'Ejaculation or cum',
    'Lactation in a sexual context',
    'Extremely disturbing content',
  ],
};

/** The examples listed for a level in the rating guide; none for a level without any. */
export const levelExamples = (label: string): string[] => EXAMPLES[label] ?? [];

/** The prohibited-content list in the main site's Terms of Service, for the Blocked entry. */
export const prohibitedContentUrl = (civitaiUrl: string) =>
  `${civitaiUrl}/content/tos#tos-prohibited-content`;
