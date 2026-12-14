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
    'Underwear straps, or a brief glimpse of underwear',
    'Tame one-piece swimsuits or leotards',
    'Foot-fetish framing',
    'Light gore and non-graphic violence',
  ],
  R: [
    'Bikinis, and one-piece swimsuits or leotards that are very sexual',
    'Underwear or lingerie worn as the outfit',
    'Nudity with no genitals visible, including full nudity',
    'A bare butt seen from behind, with no genitals or anus visible',
    'Upskirt framing with no genitals visible',
    'Big bulges',
    'Sex toys shown but not in use',
    'Suggestive poses without nudity',
    'Graphic violence',
  ],
  X: ['Visible genitals', 'Upskirt framing that shows genitals or is very explicit'],
  XXX: [
    'Sexual acts and masturbation, including a sex toy in use',
    'Ejaculation or cum',
    'Lactation in a sexual context',
    'BDSM or bondage. A captive tied up in an action scene is not bondage',
    'Extremely disturbing content',
  ],
};

/** The examples listed for a level in the rating guide; none for a level without any. */
export const levelExamples = (label: string): string[] => EXAMPLES[label] ?? [];

/** The prohibited-content list in the main site's Terms of Service, for the Blocked entry. */
export const prohibitedContentUrl = (civitaiUrl: string) =>
  `${civitaiUrl}/content/tos#tos-prohibited-content`;
