// Experiments on Flipt variant flags. Code owns each experiment's arms and default: a variant
// key Flipt returns that is not listed here renders the default, so a typo in flag state can never
// render an arm nobody built. (The week-1 nudge job skips such a user instead.) Arms change UI or
// which tips are sent, never scoring, supply or eligibility.
//
// Keep a flag's distribution fixed for the life of an experiment: Flipt buckets on
// hash(flagKey + userId), so editing the split moves users between arms. A new split is a new key.

type ExperimentDef = {
  fliptKey: string;
  variants: readonly [string, ...string[]];
  defaultVariant: string;
};

export const experiments = {
  hatTurfFeedCard: {
    fliptKey: 'exp-hat-turf-feed-card',
    variants: ['control', 'badge-popover'],
    defaultVariant: 'control',
  },
  trainingCheckoutMembershipOffer: {
    fliptKey: 'exp-training-checkout-membership-offer',
    variants: ['control', 'offer'],
    defaultVariant: 'control',
  },
  // Assigned by the membership-week1-nudge job, which keeps the arm in MembershipWeek1Enrollment.
  membershipWeek1Nudge: {
    fliptKey: 'exp-membership-week1-nudge',
    variants: ['control', 'nudge'],
    defaultVariant: 'control',
  },
} as const satisfies Record<string, ExperimentDef>;

export type ExperimentKey = keyof typeof experiments;
export type ExperimentVariant<K extends ExperimentKey> =
  (typeof experiments)[K]['variants'][number];
export const experimentKeys = Object.keys(experiments) as ExperimentKey[];

/**
 * How a user came to their arm. Only `rule` is randomised; the readout drops the rest.
 * - `pinned`: a segment whose key starts with `EXPERIMENT_PIN_SEGMENT_PREFIX` matched.
 * - `override`: a moderator's preview cookie, or a dev `FLIPT_LOCAL_OVERRIDES` entry.
 * - `unavailable`: Flipt not initialised, the flag key missing, or no assignment reached the client.
 * - `off`: the flag is disabled, or no rule matched.
 * - `invalid`: Flipt returned a variant this registry does not list.
 */
export const EXPERIMENT_ASSIGNMENT_SOURCES = [
  'rule',
  'pinned',
  'override',
  'unavailable',
  'off',
  'invalid',
] as const;
export type ExperimentAssignmentSource = (typeof EXPERIMENT_ASSIGNMENT_SOURCES)[number];

export type ExperimentAssignment = { variant: string; assignment: ExperimentAssignmentSource };
export type ExperimentAssignments = Record<ExperimentKey, ExperimentAssignment>;

export const EXPERIMENT_SURFACES = ['image-detail', 'feed-card', 'training-checkout'] as const;
export type ExperimentSurface = (typeof EXPERIMENT_SURFACES)[number];

export const HAT_TURF_CLIENT_ACTIONS = [
  'invite_view',
  'invite_dismiss',
  'hat_count_open',
  'feed_place_start',
  'feed_place_save',
  'hide_all_hats_on',
  'hide_all_hats_off',
] as const;
export const HAT_TURF_SERVER_ACTIONS = ['opt_in', 'opt_out'] as const;
export const HAT_TURF_EVENTS = ['birthday2026'] as const;
/** `hatTurf.place`'s `source` for a placement started from a feed card, kept in the sticker's `data`. */
export const HAT_TURF_FEED_SOURCE = 'feed';

export const EXPERIMENT_PIN_SEGMENT_PREFIX = 'exp-pin-';

/** Moderator-only preview: `civ-exp=hatTurfFeedCard:badge-popover`. */
export const EXPERIMENT_OVERRIDE_COOKIE = 'civ-exp';

/** The arm for a viewer whose assignment couldn't be read (deploy skew, a failed fetch). */
export function unavailableAssignment(key: ExperimentKey): ExperimentAssignment {
  return { variant: experiments[key].defaultVariant, assignment: 'unavailable' };
}

export function isExperimentVariant<K extends ExperimentKey>(
  key: K,
  variant: string | null | undefined
): variant is ExperimentVariant<K> {
  return variant != null && (experiments[key].variants as readonly string[]).includes(variant);
}

export function parseExperimentOverrides(
  raw: string | undefined
): Partial<Record<ExperimentKey, string>> {
  const out: Partial<Record<ExperimentKey, string>> = {};
  if (!raw) return out;
  for (const pair of raw.split(',')) {
    const [key, variant] = pair.split(':').map((s) => s.trim());
    if (Object.hasOwn(experiments, key) && isExperimentVariant(key as ExperimentKey, variant)) {
      out[key as ExperimentKey] = variant;
    }
  }
  return out;
}
