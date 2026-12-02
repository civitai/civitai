// Policy constants for public (user-created) challenges. Kept in shared/ so both the
// server (validation/enforcement) and the client (form limits, previews) use one source.

/** Minimum User.meta.scores.total required to create a challenge (the existing
 * "high-reputation" tier — see post.schema.ts rate-limit rules). */
export const CHALLENGE_MIN_CREATOR_SCORE = 5000;

/** Buzz taken from each paid entry to cover AI judging + platform overhead. */
export const CHALLENGE_ENTRY_HOUSE_CUT = 25;

/** Minimum entry fee. Must exceed the house cut so at least
 * (CHALLENGE_MIN_ENTRY_FEE - CHALLENGE_ENTRY_HOUSE_CUT) buzz reaches the prize pool. */
export const CHALLENGE_MIN_ENTRY_FEE = 50;

/** Upper bound on entry fee (sanity ceiling; not a product limit). */
export const CHALLENGE_MAX_ENTRY_FEE = 100_000;

/** Upper bound on the creator's optional initial prize (escrowed at creation). */
export const CHALLENGE_MAX_INITIAL_PRIZE = 10_000_000;

/** How far before startsAt a user challenge becomes eligible to appear in the feed. The feed also
 * AND's the independent moderation-scan gate, so this only bounds how EARLY it can show. */
export const CHALLENGE_USER_VISIBLE_LEAD_DAYS = 7;

/** Minimum lead time between now and a user challenge's startsAt — blocks "starts right now". */
export const CHALLENGE_MIN_START_LEAD_HOURS = 3;

/** Feed-visibility timestamp for a user challenge: CHALLENGE_USER_VISIBLE_LEAD_DAYS before start. */
export function getUserChallengeVisibleAt(startsAt: Date): Date {
  return new Date(startsAt.getTime() - CHALLENGE_USER_VISIBLE_LEAD_DAYS * 24 * 60 * 60 * 1000);
}

/** Earliest allowed startsAt for a user challenge (now + CHALLENGE_MIN_START_LEAD_HOURS). */
export function getMinUserChallengeStartsAt(from: Date = new Date()): Date {
  return new Date(from.getTime() + CHALLENGE_MIN_START_LEAD_HOURS * 60 * 60 * 1000);
}

/** Minimum user-challenge duration — a shorter challenge can't realistically collect entries. */
export const CHALLENGE_MIN_DURATION_HOURS = 24;
export const CHALLENGE_MIN_DURATION_MS = CHALLENGE_MIN_DURATION_HOURS * 60 * 60 * 1000;

/** Maximum user-challenge duration — bounds how long one occupies a concurrent-challenge slot. */
export const CHALLENGE_MAX_DURATION_DAYS = 30;
export const CHALLENGE_MAX_DURATION_MS = CHALLENGE_MAX_DURATION_DAYS * 24 * 60 * 60 * 1000;

/** Max lead time between now and a user challenge's startsAt — blocks far-future squatting. */
export const CHALLENGE_MAX_START_LEAD_DAYS = 30;

/** Latest allowed startsAt for a user challenge (now + CHALLENGE_MAX_START_LEAD_DAYS). */
export function getMaxUserChallengeStartsAt(from: Date = new Date()): Date {
  return new Date(from.getTime() + CHALLENGE_MAX_START_LEAD_DAYS * 24 * 60 * 60 * 1000);
}

/** Max simultaneously Scheduled+Active user-created challenges, by membership tier.
 * (fib: free 1, bronze 2, silver 3, gold 5; founder treated as bronze.) */
export const CHALLENGE_TIER_ACTIVE_LIMITS: Record<string, number> = {
  free: 1,
  founder: 2,
  bronze: 2,
  silver: 3,
  gold: 5,
};

export const CHALLENGE_DEFAULT_ACTIVE_LIMIT = 1;

export function describeActiveLimitsByTier() {
  const byLimit = new Map<number, string[]>();
  for (const [tier, limit] of Object.entries(CHALLENGE_TIER_ACTIVE_LIMITS))
    byLimit.set(limit, [...(byLimit.get(limit) ?? []), tier[0].toUpperCase() + tier.slice(1)]);
  return [...byLimit]
    .sort(([a], [b]) => a - b)
    .map(([limit, tiers]) => `${tiers.join(' and ')} ${limit}`)
    .join(', ');
}

export function getChallengeActiveLimit(tier?: string | null): number {
  if (!tier) return CHALLENGE_DEFAULT_ACTIVE_LIMIT;
  return CHALLENGE_TIER_ACTIVE_LIMITS[tier] ?? CHALLENGE_DEFAULT_ACTIVE_LIMIT;
}

/** Max User-source challenges a single user may create in a rolling 24h window. Counts current
 * rows only — deleting a challenge and recreating one still frees up a slot (see
 * assertUnderDailyCreateLimit); this bounds average creation rate, not deletion churn. */
export const CHALLENGE_CREATE_DAILY_LIMIT = 5;

/** Net buzz a single paid entry contributes to the prize pool (never negative). */
export function getEntryPoolContribution(entryFee: number): number {
  return Math.max(0, entryFee - CHALLENGE_ENTRY_HOUSE_CUT);
}

// The label a category is scored under becomes a JSON key in the AI review schema; it must be
// stable across the write, the AI prompt, and the ranking lookup. Normalize once at write time.
export const sanitizeCategoryLabel = (s: string) =>
  s.replace(/"/g, "'").replace(/\s+/g, ' ').trim();

// Vibe groups the judging categories are organized into (used for the grouped picker in the form).
export const CHALLENGE_CATEGORY_GROUPS = [
  'Universal',
  'Horror / Dark',
  'Comedy / Playful',
  'Cute / Wholesome',
  'Beauty / Glamour',
  'Sci-Fi / Fantasy',
  'Action / Drama',
] as const;
export type ChallengeCategoryGroup = (typeof CHALLENGE_CATEGORY_GROUPS)[number];

// Curated judging categories a public-challenge creator can weight. `theme` is mandatory (schema
// refine) and its gate always applies. `criteria` is the scoring instruction injected into the AI
// judge per selected category — the server derives label + criteria from the key, so the client can
// never inject its own criteria text. Keep criteria free of double quotes (they become JSON keys/
// comments in the review schema; the sanitizer collapses quotes/whitespace anyway).
export const CHALLENGE_PRESET_CATEGORIES = {
  theme: {
    label: 'Theme',
    group: 'Universal',
    criteria:
      'How well the entry fits and interprets the challenge theme; higher for a clear, strong, on-theme interpretation.',
  },
  creativity: {
    label: 'Creativity',
    group: 'Universal',
    criteria:
      'Originality and inventiveness of the concept; higher for fresh, unexpected takes over clichés.',
  },
  aesthetic: {
    label: 'Aesthetic',
    group: 'Universal',
    criteria:
      'Overall visual appeal — composition, color, lighting, and style; higher for striking, well-composed images.',
  },
  technical: {
    label: 'Technical Quality',
    group: 'Universal',
    criteria:
      'Rendering correctness — coherent anatomy and objects, clean detail, minimal artifacts or distortions.',
  },
  emotion: {
    label: 'Emotional Impact',
    group: 'Universal',
    criteria: 'Mood and atmosphere; higher for images that strongly evoke a feeling.',
  },
  storytelling: {
    label: 'Storytelling',
    group: 'Universal',
    criteria:
      'How well the image conveys a narrative or sense of scene; higher for a clear, compelling story.',
  },
  gruesomeness: {
    label: 'Gruesomeness',
    group: 'Horror / Dark',
    criteria:
      'How visceral and gory the imagery is; higher for convincingly grisly, unsettling detail.',
  },
  dread: {
    label: 'Dread',
    group: 'Horror / Dark',
    criteria:
      'Tension, unease, and a sense of impending danger; higher for a strong sense of dread.',
  },
  creepiness: {
    label: 'Creepiness',
    group: 'Horror / Dark',
    criteria: 'How eerie or disturbing the entry feels; higher for genuinely unnerving results.',
  },
  shock: {
    label: 'Shock Value',
    group: 'Horror / Dark',
    criteria: 'Boldness and impact; higher for provocatively surprising imagery.',
  },
  humor: {
    label: 'Humor',
    group: 'Comedy / Playful',
    criteria: 'How funny or amusing the entry is; higher for genuinely funny results.',
  },
  wittiness: {
    label: 'Wittiness',
    group: 'Comedy / Playful',
    criteria: 'Cleverness and conceptual wit of the idea; higher for sharp, clever concepts.',
  },
  absurdity: {
    label: 'Absurdity',
    group: 'Comedy / Playful',
    criteria: 'Surreal, ridiculous invention; higher for wonderfully absurd ideas.',
  },
  wordplay: {
    label: 'Wordplay',
    group: 'Comedy / Playful',
    criteria:
      'A visual pun, double meaning or hidden joke the image itself shows; higher for wordplay that rewards a second look.',
  },
  cuteness: {
    label: 'Cuteness',
    group: 'Cute / Wholesome',
    criteria: 'How adorable or endearing the subject is; higher for irresistibly cute results.',
  },
  charm: {
    label: 'Charm',
    group: 'Cute / Wholesome',
    criteria: 'Overall charm and likeability; higher for warm, appealing entries.',
  },
  wholesomeness: {
    label: 'Wholesomeness',
    group: 'Cute / Wholesome',
    criteria: 'How heartwarming or wholesome the mood is; higher for uplifting, feel-good images.',
  },
  elegance: {
    label: 'Elegance',
    group: 'Beauty / Glamour',
    criteria:
      'Grace and refinement of the composition and subject; higher for elegant, polished results.',
  },
  sensuality: {
    label: 'Sensuality',
    group: 'Beauty / Glamour',
    criteria: 'Tasteful, confident allure; higher for compellingly sensual imagery.',
  },
  glamour: {
    label: 'Glamour',
    group: 'Beauty / Glamour',
    criteria: 'Glamour and style; higher for striking, fashionable presentation.',
  },
  futurism: {
    label: 'Futurism',
    group: 'Sci-Fi / Fantasy',
    criteria:
      'How convincingly futuristic or high-tech the vision is; higher for imaginative, believable future tech.',
  },
  worldbuilding: {
    label: 'Worldbuilding',
    group: 'Sci-Fi / Fantasy',
    criteria:
      'Depth and coherence of the world or setting; higher for rich, immersive environments.',
  },
  epicness: {
    label: 'Epicness',
    group: 'Sci-Fi / Fantasy',
    criteria: 'Scale and grandeur; higher for sweeping, awe-inspiring imagery.',
  },
  detail: {
    label: 'Detail',
    group: 'Sci-Fi / Fantasy',
    criteria:
      'Richness and density of meaningful detail; higher for intricate, rewarding-to-explore images.',
  },
  dynamism: {
    label: 'Dynamism',
    group: 'Action / Drama',
    criteria: 'Sense of motion and energy; higher for dynamic, kinetic compositions.',
  },
  intensity: {
    label: 'Intensity',
    group: 'Action / Drama',
    criteria: 'Emotional or dramatic intensity; higher for gripping, high-stakes imagery.',
  },
  cinematics: {
    label: 'Cinematics',
    group: 'Action / Drama',
    criteria:
      'Cinematic quality — lighting, framing, and mood like a film still; higher for cinematic results.',
  },
} as const satisfies Record<
  string,
  { label: string; group: ChallengeCategoryGroup; criteria: string }
>;

export type ChallengeCategoryKey = keyof typeof CHALLENGE_PRESET_CATEGORIES;
export const CHALLENGE_CATEGORY_KEYS = Object.keys(CHALLENGE_PRESET_CATEGORIES) as [
  ChallengeCategoryKey,
  ...ChallengeCategoryKey[]
];

// Shape of one judging-category row in the creator form (RHF field-array item). label + criteria
// are display-only copies — the server re-derives them from `key` at write time. `key` is a plain
// string: the category library is DB-owned (ChallengeCategory table) and may contain categories
// beyond the presets baked into this file.
export type CategoryWeightRow = {
  key: string;
  label: string;
  criteria: string;
  weight: number;
};

// Theme + up to 3 more.
export const MAX_CATEGORIES = 4;

// Presets a non-Theme row may pick; Theme is reserved for the always-present first row.
export const ADDABLE_PRESET_KEYS = CHALLENGE_CATEGORY_KEYS.filter((key) => key !== 'theme');

export function makeRow(key: ChallengeCategoryKey): CategoryWeightRow {
  const preset = CHALLENGE_PRESET_CATEGORIES[key];
  return { key, label: preset.label, criteria: preset.criteria, weight: 0 };
}

// Default starting categories mirror the daily rubric split (theme 50 / wittiness 15 / humor 15 /
// aesthetic 20 = 100) so a creator has a sensible default without configuring anything. Theme stays
// first + non-removable; the other three are freely editable or removable. Seeded into the form's
// defaultValues so useFieldArray starts populated with no seeding effect.
export const DEFAULT_CATEGORY_ROWS: CategoryWeightRow[] = [
  { ...makeRow('theme'), weight: 50 },
  { ...makeRow('wittiness'), weight: 15 },
  { ...makeRow('humor'), weight: 15 },
  { ...makeRow('aesthetic'), weight: 20 },
];

// Named rubrics the system daily rotates through (docs/features/challenge-platform.md §3). Theme is
// 50 in every set so the theme gate weighs the same every day; only the other half changes.
export const DAILY_RUBRIC_SETS = {
  craft: { label: 'Craft', weights: { theme: 50, technical: 20, aesthetic: 20, detail: 10 } },
  cozy: { label: 'Cozy', weights: { theme: 50, charm: 20, wholesomeness: 15, aesthetic: 15 } },
  mood: { label: 'Mood', weights: { theme: 50, emotion: 25, cinematics: 15, aesthetic: 10 } },
  story: {
    label: 'Story',
    weights: { theme: 50, storytelling: 25, creativity: 15, aesthetic: 10 },
  },
  clever: { label: 'Clever', weights: { theme: 50, wordplay: 25, wittiness: 15, aesthetic: 10 } },
  epic: { label: 'Epic', weights: { theme: 50, epicness: 20, worldbuilding: 20, aesthetic: 10 } },
  cute: { label: 'Cute', weights: { theme: 50, cuteness: 25, charm: 15, aesthetic: 10 } },
  action: { label: 'Action', weights: { theme: 50, dynamism: 20, intensity: 15, cinematics: 15 } },
  spooky: { label: 'Spooky', weights: { theme: 50, dread: 20, creepiness: 20, aesthetic: 10 } },
  glam: { label: 'Glam', weights: { theme: 50, elegance: 25, glamour: 15, aesthetic: 10 } },
  // The pre-rotation daily rubric itself, not a copy of it.
  comedy: { label: 'Comedy', weights: null },
} as const satisfies Record<
  string,
  { label: string; weights: Partial<Record<ChallengeCategoryKey, number>> | null }
>;
export type DailyRubricSetKey = keyof typeof DAILY_RUBRIC_SETS;

export function dailyRubricSetRows(setKey: DailyRubricSetKey): CategoryWeightRow[] {
  const { weights } = DAILY_RUBRIC_SETS[setKey];
  if (!weights) return DEFAULT_CATEGORY_ROWS;
  return Object.entries(weights).map(([key, weight]) => ({
    ...makeRow(key as ChallengeCategoryKey),
    weight,
  }));
}

// Judges a public-challenge creator may pick. Keyed on NAME (env-stable). "CivChan NSFW" is
// excluded even though user challenges can allow NSFW levels — it shares CivChan's userId, and
// NSFW entries are judged with the standard rubrics for now (product call pending).
export const USER_SELECTABLE_JUDGE_NAMES = ['CivBot', 'CivChan'] as const;

// Shared copy for the "offer this judge to users" toggle (raw Switch in JudgeSettingsPanel, RHF
// InputSwitch in CreateJudgeModal) so both stay in sync.
export const JUDGE_USER_SELECTABLE_FIELD = {
  label: 'Selectable by users',
  description: 'Show this judge in the user challenge-create form',
} as const;

/**
 * Ceiling on `Challenge.metadata.resourceConcept`, applied BOTH where it is generated and where it
 * is parsed back. The parse-time cap matters because the column is hand-editable: an oversized
 * value would ride into the review prompt and every pairwise comparison for the whole challenge.
 */
export const RESOURCE_CONCEPT_MAX_LENGTH = 200;

/** Max challenges processed concurrently inside a single job run. Bounded by DB load + OpenRouter rate limits. */
export const CHALLENGE_JOB_CONCURRENCY = 5;
/** Max challenges a single job run pulls from a selector. Remaining work rolls to the next tick. */
export const CHALLENGE_JOB_BATCH_SIZE = 200;
