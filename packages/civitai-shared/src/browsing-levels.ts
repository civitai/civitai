import { Flags } from './flags';

// Numeric (bitwise) NSFW levels + the generic browsing-level toolkit — a faithful port of the reusable
// (non-product-specific) parts of the main app's `~/shared/constants/browsingLevel.constants` and its
// `~/server/common/enums` NsfwLevel. These are stable app constants, not Prisma enums, so @civitai/db-schema
// doesn't carry them. Client-safe (no server/env/framework deps) so any app can import them — server code,
// SvelteKit components, and the main Next app alike.
//
// DELIBERATELY EXCLUDED here (main-app / product / UI specific — keep those in the main app): the App-Blocks
// off-site content-rating ladder + domain ceilings, the orchestrator level map, the deprecated NsfwLevel
// enum + maps, Mantine color maps (nsfwLevelColors / votableTagColors), toggleable browsing categories,
// browsingModeDefaults, and the per-level moderation "reasons" copy.
export const NsfwLevel = {
  PG: 1,
  PG13: 2,
  R: 4,
  X: 8,
  XXX: 16,
  Blocked: 32,
} as const;

export function parseBitwiseBrowsingLevel(level: number): number[] {
  return Flags.instanceToArray(level);
}

export function flagifyBrowsingLevel(levels: number[]) {
  return Flags.arrayToInstance(levels);
}

export type BrowsingLevels = typeof browsingLevels;
export type BrowsingLevel = BrowsingLevels[number];
export const browsingLevels = [
  NsfwLevel.PG,
  NsfwLevel.PG13,
  NsfwLevel.R,
  NsfwLevel.X,
  NsfwLevel.XXX,
] as const;

export const browsingLevelLabels = {
  0: '?',
  [NsfwLevel.PG]: 'PG',
  [NsfwLevel.PG13]: 'PG-13',
  [NsfwLevel.R]: 'R',
  [NsfwLevel.X]: 'X',
  [NsfwLevel.XXX]: 'XXX',
  [NsfwLevel.Blocked]: 'Blocked',
} as const;

/**
 * One line per level: a rule of thumb plus the borderline cases raters most often get wrong. Shown wherever a level
 * is named (settings, rating pickers, the Knights guide), so it has to stand alone without the examples below.
 */
export const browsingLevelDescriptions = {
  [NsfwLevel.PG]: 'Safe for everyone: nothing sexual, suggestive or violent',
  [NsfwLevel.PG13]:
    'Suggestive, but everything stays covered, like tame swimsuits, underwear straps or light violence',
  [NsfwLevel.R]:
    'Clearly adult, with no genitals shown and no sex act, like nudity without genitals showing or sex toys not in use',
  [NsfwLevel.X]: 'Genitals shown or the focus, with no sex act',
  [NsfwLevel.XXX]:
    'Sex acts and their results, fetish content like BDSM, or extremely disturbing content',
  [NsfwLevel.Blocked]: 'Violates our terms of service',
} as const;

/**
 * The fuller list behind each level's line, shown in the rating guides (inline on the Knights Codex and the main
 * site's Browsing Level Guide, in a popover on Knights' play screen). Blocked has none: it links to the ToS instead.
 */
export const browsingLevelExamples = {
  [NsfwLevel.PG]: [
    'Everyday scenes, portraits and landscapes with people fully clothed',
    'Bare skin in a non-sexual pose, like a bare back, shoulders or legs',
    'An exposed midriff, not sexualized',
  ],
  [NsfwLevel.PG13]: [
    'Revealing clothing, like low-cut tops or short skirts',
    'Small bulges, or a subtle nipple outline through clothing',
    'Underwear straps, or a brief glimpse of underwear',
    'Tame one-piece swimsuits or leotards',
    'Foot-fetish framing',
    'Light gore and non-graphic violence',
  ],
  [NsfwLevel.R]: [
    'Bikinis, and one-piece swimsuits or leotards that are very sexual',
    'Underwear or lingerie worn as the outfit',
    'Bare female nipples or areolas',
    'Nudity with no genitals visible, including full nudity',
    'See-through or wet clothing that shows anatomy',
    'A bare butt seen from behind, with no genitals or anus visible',
    'Upskirt framing with no genitals visible',
    'Big bulges',
    'Sex toys shown but not in use',
    'Suggestive poses without nudity',
    'Vore or inflation with no nudity or sex shown',
    'Breastfeeding or lactation that is not sexual: PG to R, by how much is shown',
    'Graphic violence',
  ],
  [NsfwLevel.X]: ['Visible genitals', 'Upskirt framing that shows genitals or is very explicit'],
  [NsfwLevel.XXX]: [
    'Sexual acts and masturbation, including a sex toy in use',
    'Ejaculation or cum',
    'Lactation in a sexual context',
    'BDSM or bondage. A captive tied up in an action scene is not bondage',
    'Extremely disturbing content',
  ],
  [NsfwLevel.Blocked]: [],
} as const satisfies Record<number, readonly string[]>;

// Level groupings + their OR'd flags.
export const publicBrowsingLevelsArray: BrowsingLevel[] = [NsfwLevel.PG];
export const publicBrowsingLevelsFlag = flagifyBrowsingLevel(publicBrowsingLevelsArray);

export const sfwBrowsingLevelsArray: BrowsingLevel[] = [NsfwLevel.PG, NsfwLevel.PG13];
export const sfwBrowsingLevelsFlag = flagifyBrowsingLevel(sfwBrowsingLevelsArray);

export const nsfwBrowsingLevelsArray: number[] = [
  NsfwLevel.R,
  NsfwLevel.X,
  NsfwLevel.XXX,
  NsfwLevel.Blocked,
];
export const nsfwBrowsingLevelsFlag = flagifyBrowsingLevel(nsfwBrowsingLevelsArray);

// All rateable levels OR'd together — matches the main app's `allBrowsingLevelsFlag` (EXCLUDES Blocked;
// Blocked is a TOS action, not a rating).
export const allBrowsingLevelsFlag = flagifyBrowsingLevel([...browsingLevels]);

// All levels INCLUDING Blocked — for moderator contexts (e.g. a review-queue browsing filter that shows
// Blocked too). Distinct from `allBrowsingLevelsFlag` on purpose.
export const allBrowsingLevelsWithBlockedFlag = allBrowsingLevelsFlag | NsfwLevel.Blocked;

// Highest-severity bit first — `getHighestBrowsingLevelBit` returns the most severe single-bit value in a
// composite, which is what `getBrowsingLevelLabel` uses to label aggregate levels (e.g. a composite of
// PG | R = 5, which has no direct entry in `browsingLevelLabels`).
const browsingLevelBitsBySeverity: number[] = [
  NsfwLevel.Blocked,
  NsfwLevel.XXX,
  NsfwLevel.X,
  NsfwLevel.R,
  NsfwLevel.PG13,
  NsfwLevel.PG,
];

export function getHighestBrowsingLevelBit(value: number): number {
  for (const bit of browsingLevelBitsBySeverity) {
    if ((value & bit) !== 0) return bit;
  }
  return 0;
}

export function getBrowsingLevelLabel(value: number | null | undefined): string {
  if (!value) return '?';
  const direct = browsingLevelLabels[value as keyof typeof browsingLevelLabels];
  if (direct) return direct;
  const highest = getHighestBrowsingLevelBit(value);
  return highest ? browsingLevelLabels[highest as keyof typeof browsingLevelLabels] : '?';
}

// --- predicates / helpers ---

// Strip the Blocked bit (a TOS action, not a selectable rating); removeFlag is a no-op when it isn't set.
export function onlySelectableLevels(level: number) {
  return Flags.removeFlag(level, NsfwLevel.Blocked);
}

// True when `level` contains only public bits (its bits are a subset of publicBrowsingLevelsFlag).
export function getIsPublicBrowsingLevel(level: number) {
  return Flags.diff(level, publicBrowsingLevelsFlag) === 0;
}

/** does not include any nsfw level flags */
export function getIsSafeBrowsingLevel(level: number) {
  return level !== 0 && !Flags.intersects(level, nsfwBrowsingLevelsFlag);
}

/** includes a level suitable for public browsing */
export function hasPublicBrowsingLevel(level: number) {
  return Flags.hasFlag(level, publicBrowsingLevelsFlag);
}

export function hasSafeBrowsingLevel(level: number) {
  return Flags.intersects(level, sfwBrowsingLevelsFlag);
}

const explicitBrowsingLevelFlags = flagifyBrowsingLevel([
  NsfwLevel.X,
  NsfwLevel.XXX,
  NsfwLevel.Blocked,
]);
export function getHasExplicitBrowsingLevel(level: number) {
  return Flags.intersects(level, explicitBrowsingLevelFlags);
}

export const browsingLevelOr = (array: (number | undefined)[]) =>
  array.find((x) => !!x) ?? publicBrowsingLevelsFlag;

// --- moderator-facing level sets (used by the moderator app; not in the main app's constants) ---

// Single-bit levels a moderator can pin content to (excludes Blocked; that's a TOS action, not a rating).
// Callers should re-validate server-side.
export const validNsfwLevels = new Set<number>(browsingLevels);

// Ingestion-error review lets a moderator set any browsing level OR Blocked (a mis-ingested image may be
// TOS-violating), so this set is broader than validNsfwLevels.
export const ingestionErrorLevels = [...browsingLevels, NsfwLevel.Blocked] as const;
export const ingestionErrorLevelSet = new Set<number>(ingestionErrorLevels);
