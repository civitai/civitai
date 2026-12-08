import * as z from 'zod';

/**
 * The `new-order:config` system-store value: vote limits shared by both Knights games, and the daily abuse scan's
 * thresholds. Its two writers, the main-app moderator endpoint and the moderator Config page, validate and merge
 * through this module, and its readers fall back to these defaults, so the page's "Default" is the value that runs.
 */

/**
 * Used when `new-order:config` is absent or unreadable, and by Knights for any limit the stored config lacks (the old
 * game instead denies every vote when a stored config lacks one). Both writers always store all three.
 */
export const NEW_ORDER_VOTE_LIMIT_DEFAULTS = { perMinute: 40, perHour: 600, perDay: 3000 } as const;

export const NEW_ORDER_VOTE_LIMIT_KEYS = ['perMinute', 'perHour', 'perDay'] as const;

export const NEW_ORDER_VOTE_LIMIT_LABELS: Record<NewOrderVoteLimitKey, string> = {
  perMinute: 'Votes per minute',
  perHour: 'Votes per hour',
  perDay: 'Votes per day',
};

export const NEW_ORDER_ABUSE_DETECTION_DEFAULTS = {
  minTotalRatings: 10,
  havingDominantPct: 10,
  havingAvgPerMinute: 10,
  smiteDominantPct: 100,
  smiteMaxUniqueRatings: 1,
} as const;

/** Auto-smite runs only when stored as `true`. */
export const NEW_ORDER_AUTO_SMITE_DEFAULT = false;

/**
 * Both scans flag, and auto-smite picks, any player who used this many distinct levels or fewer. Most served images sit
 * on one or two levels, so a higher cap would match players who rate honestly.
 */
export const NEW_ORDER_SMITE_MAX_UNIQUE_RATINGS_LIMIT = 2;

export type NewOrderVoteLimitKey = (typeof NEW_ORDER_VOTE_LIMIT_KEYS)[number];
export type NewOrderVoteLimits = Record<NewOrderVoteLimitKey, number>;
export type NewOrderAbuseDetection = {
  -readonly [K in keyof typeof NEW_ORDER_ABUSE_DETECTION_DEFAULTS]: number;
};
export type NewOrderAbuseDetectionKey = keyof NewOrderAbuseDetection;

// Per-pool weights; finite, so a stored value never produces NaN pool targets.
const poolWeightsSchema = z
  .array(z.number().refine(Number.isFinite, { message: 'weight must be finite' }).min(0))
  .length(3);

const limit = z.number().int().min(1);

export const newOrderConfigPatchSchema = z.object({
  perMinute: limit.optional(),
  perHour: limit.optional(),
  perDay: limit.optional(),
  autoSmiteAbusers: z.boolean().optional(),
  abuseDetection: z
    .object({
      minTotalRatings: z.number().int().min(1).optional(),
      // Flags for the report only, so a low share is allowed; 0 would flag every active player.
      havingDominantPct: z.number().min(1).max(100).optional(),
      havingAvgPerMinute: z.number().positive().optional(),
      // Decides smites: under half, a normal rater's most-used level would qualify.
      smiteDominantPct: z.number().min(50).max(100).optional(),
      smiteMaxUniqueRatings: z
        .number()
        .int()
        .min(1)
        .max(NEW_ORDER_SMITE_MAX_UNIQUE_RATINGS_LIMIT)
        .optional(),
    })
    .optional(),
  poolQuotas: z
    .object({
      Acolyte: poolWeightsSchema.optional(),
      Knight: poolWeightsSchema.optional(),
      Templar: poolWeightsSchema.optional(),
    })
    .optional(),
});

export type NewOrderConfigPatch = z.infer<typeof newOrderConfigPatchSchema>;

const abuseDetectionShape = newOrderConfigPatchSchema.shape.abuseDetection.unwrap().shape;

/** Whether a stored threshold is a finite number inside the bounds a save enforces. */
export const newOrderAbuseDetectionValid = (key: NewOrderAbuseDetectionKey, value: unknown) =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  abuseDetectionShape[key].safeParse(value).success;

/** A usable vote limit: a whole number of at least 1. */
export const isLimit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1;

/** A shallow copy of a plain object; anything else (null, an array, a scalar) reads as empty. */
export const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};

/**
 * The stored config with `patch` applied: top-level fields overwrite, `abuseDetection` and `poolQuotas` merge one
 * level deep, and keys this module does not know are kept. Every result carries all three limits: the old game
 * denies every vote when a stored config lacks one.
 */
export function mergeNewOrderConfig(
  existing: unknown,
  patch: NewOrderConfigPatch
): Record<string, unknown> & NewOrderVoteLimits {
  const stored = asObject(existing);
  const merged: Record<string, unknown> = { ...stored, ...patch };
  for (const key of ['abuseDetection', 'poolQuotas'] as const) {
    if (patch[key] === undefined) continue;
    merged[key] = { ...asObject(stored[key]), ...patch[key] };
  }
  for (const key of NEW_ORDER_VOTE_LIMIT_KEYS)
    if (!isLimit(merged[key])) merged[key] = NEW_ORDER_VOTE_LIMIT_DEFAULTS[key];
  return merged as Record<string, unknown> & NewOrderVoteLimits;
}
