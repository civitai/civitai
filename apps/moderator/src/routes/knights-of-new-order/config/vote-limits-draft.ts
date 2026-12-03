import {
  NEW_ORDER_ABUSE_DETECTION_DEFAULTS,
  NEW_ORDER_SMITE_MAX_UNIQUE_RATINGS_LIMIT,
  NEW_ORDER_VOTE_LIMIT_DEFAULTS,
  newOrderConfigPatchSchema,
  type NewOrderAbuseDetectionKey,
  type NewOrderVoteLimits,
} from '@civitai/shared/new-order-config';
import type { VoteLimitsSettings } from '$lib/server/knights/vote-limits-config.service';
import { defaultLabel } from './config-draft';

export type LimitKey = keyof NewOrderVoteLimits;
export type ThresholdKey = NewOrderAbuseDetectionKey;
type VoteLimitsFields = Omit<VoteLimitsSettings, 'stored'>;

export const LIMIT_KEYS: LimitKey[] = ['perMinute', 'perHour', 'perDay'];
export const FLAG_KEYS: ThresholdKey[] = [
  'minTotalRatings',
  'havingDominantPct',
  'havingAvgPerMinute',
];
export const SMITE_KEYS: ThresholdKey[] = ['smiteDominantPct', 'smiteMaxUniqueRatings'];
const THRESHOLD_KEYS = [...FLAG_KEYS, ...SMITE_KEYS];

export const AUTO_SMITE_FIELD = 'autoSmiteAbusers';
export const SMITE_CONFIRM_FIELD = 'confirmSmite';
/** Form field that asks to remove a stored threshold, so the scan uses its default. */
export const thresholdDefaultField = (key: ThresholdKey) => `default.${key}`;

export const LIMIT_ROWS: Record<LimitKey, { label: string; description: string }> = {
  perMinute: {
    label: 'Votes per minute',
    description: 'Most votes one player can cast in a minute.',
  },
  perHour: { label: 'Votes per hour', description: 'Most votes one player can cast in an hour.' },
  perDay: { label: 'Votes per day', description: 'Most votes one player can cast in a UTC day.' },
};

export const THRESHOLD_ROWS: Record<
  ThresholdKey,
  { label: string; unit: string; range: string; description: string }
> = {
  minTotalRatings: {
    label: 'Minimum ratings to flag',
    unit: 'ratings',
    range: 'a whole number of at least 1',
    description: 'Fewest ratings a player needs before the abuse scan can flag them.',
  },
  havingDominantPct: {
    label: 'Flag at dominant share',
    unit: '%',
    range: '1 to 100',
    description: 'Share of a player’s ratings on their most-used level that flags them.',
  },
  havingAvgPerMinute: {
    label: 'Flag at ratings per minute',
    unit: 'per minute',
    range: 'a number greater than 0',
    description: 'Average ratings per minute that flags a player.',
  },
  smiteDominantPct: {
    label: 'Smite at dominant share',
    unit: '%',
    range: '50 to 100',
    description:
      'Share of a flagged player’s ratings on their most-used level that gets them smitten.',
  },
  smiteMaxUniqueRatings: {
    label: 'Smite at most distinct levels',
    unit: 'levels',
    range: `a whole number from 1 to ${NEW_ORDER_SMITE_MAX_UNIQUE_RATINGS_LIMIT}`,
    description:
      'A flagged player who used this many different rating levels or fewer gets smitten.',
  },
};

const count = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 20 });

const showThreshold = (key: ThresholdKey, value: number) => {
  const { unit } = THRESHOLD_ROWS[key];
  if (unit === '%') return `${count(value)}%`;
  return `${count(value)} ${value === 1 ? unit.replace(/s$/, '') : unit}`;
};

/** The default the scan uses for a threshold, shown as the box shows a value. */
export const thresholdDefault = (key: ThresholdKey) =>
  showThreshold(key, NEW_ORDER_ABUSE_DETECTION_DEFAULTS[key]);

export const limitDefault = (key: LimitKey) => `${count(NEW_ORDER_VOTE_LIMIT_DEFAULTS[key])} votes`;

export type VoteLimitsDraft = {
  limits: Record<LimitKey, string>;
  /** Blank with nothing stored is the default; `reset` removes a stored value. */
  thresholds: Record<ThresholdKey, { text: string; reset: boolean }>;
  autoSmite: boolean;
};

export function seedVoteLimits(settings: VoteLimitsSettings): VoteLimitsDraft {
  return {
    limits: Object.fromEntries(
      LIMIT_KEYS.map((key) => [key, String(settings.limits[key])])
    ) as VoteLimitsDraft['limits'],
    thresholds: Object.fromEntries(
      THRESHOLD_KEYS.map((key) => {
        const stored = settings.abuseDetection[key];
        return [key, { text: stored === undefined ? '' : String(stored), reset: false }];
      })
    ) as VoteLimitsDraft['thresholds'],
    autoSmite: settings.autoSmiteAbusers,
  };
}

const limitText = (text: string) => text.trim().replaceAll(',', '');
const NUMBER = /^\d+(\.\d+)?$/;

/** What a threshold box would post: a number as text, `clear`, or null when unchanged. */
function thresholdChange(
  settings: VoteLimitsSettings,
  draft: VoteLimitsDraft,
  key: ThresholdKey
): string | 'clear' | null {
  const stored = settings.abuseDetection[key];
  const { text, reset } = draft.thresholds[key];
  if (reset) return stored === undefined ? null : 'clear';
  const trimmed = text.trim();
  if (trimmed === '' && stored === undefined) return null;
  return NUMBER.test(trimmed) && Number(trimmed) === stored ? null : trimmed;
}

const limitChanged = (settings: VoteLimitsSettings, draft: VoteLimitsDraft, key: LimitKey) =>
  limitText(draft.limits[key]) !== String(settings.limits[key]);

export const voteLimitsChangeCount = (settings: VoteLimitsSettings, draft: VoteLimitsDraft) =>
  LIMIT_KEYS.filter((key) => limitChanged(settings, draft, key)).length +
  THRESHOLD_KEYS.filter((key) => thresholdChange(settings, draft, key) !== null).length +
  (draft.autoSmite !== settings.autoSmiteAbusers ? 1 : 0);

/** Inline messages per box. A blank box is an error, never a 0: a limit is required, and a stored threshold needs a reset. */
export function voteLimitsErrors(
  settings: VoteLimitsSettings,
  draft: VoteLimitsDraft
): Record<LimitKey | ThresholdKey, string | null> {
  const errors = {} as Record<LimitKey | ThresholdKey, string | null>;
  for (const key of LIMIT_KEYS)
    errors[key] = /^[1-9]\d*$/.test(limitText(draft.limits[key]))
      ? null
      : 'Enter a whole number of at least 1.';
  for (const key of THRESHOLD_KEYS) {
    const change = thresholdChange(settings, draft, key);
    if (change === null || change === 'clear') errors[key] = null;
    else if (change === '') errors[key] = 'Enter a number, or reset it to the default.';
    else {
      const valid =
        NUMBER.test(change) &&
        newOrderConfigPatchSchema.safeParse({ abuseDetection: { [key]: Number(change) } }).success;
      errors[key] = valid ? null : `Enter ${THRESHOLD_ROWS[key].range}.`;
    }
  }
  return errors;
}

/** Mirrors the service: turning auto-smite on, or changing any threshold while it is on, asks first. */
export const needsSmiteConfirm = (settings: VoteLimitsSettings, draft: VoteLimitsDraft) =>
  draft.autoSmite &&
  (!settings.autoSmiteAbusers ||
    THRESHOLD_KEYS.some((key) => thresholdChange(settings, draft, key) !== null));

/** The whole form: every limit and the switch, plus the thresholds that changed. */
export function voteLimitsFormData(
  settings: VoteLimitsSettings,
  draft: VoteLimitsDraft,
  confirmed: boolean
): FormData {
  const form = new FormData();
  for (const key of LIMIT_KEYS) form.set(key, limitText(draft.limits[key]));
  form.set(AUTO_SMITE_FIELD, String(draft.autoSmite));
  for (const key of THRESHOLD_KEYS) {
    const change = thresholdChange(settings, draft, key);
    if (change === 'clear') form.set(thresholdDefaultField(key), 'true');
    else if (change !== null) form.set(key, change);
  }
  if (confirmed) form.set(SMITE_CONFIRM_FIELD, 'true');
  return form;
}

/** What a recorded change moved, in the section's words. `before` is null for the first save. */
export function voteLimitsSummary(
  before: VoteLimitsFields | null,
  after: VoteLimitsFields | null
): string {
  if (!after) return 'Cleared';
  const parts: string[] = [];
  const moved = (label: string, a: string, b: string) => {
    if (!before) parts.push(`${label}: ${b}`);
    else if (a !== b) parts.push(`${label}: ${a} to ${b}`);
  };
  for (const key of LIMIT_KEYS)
    moved(LIMIT_ROWS[key].label, before ? count(before.limits[key]) : '', count(after.limits[key]));
  const threshold = (fields: VoteLimitsFields | null, key: ThresholdKey) => {
    const value = fields?.abuseDetection[key];
    return value === undefined ? defaultLabel(thresholdDefault(key)) : showThreshold(key, value);
  };
  for (const key of THRESHOLD_KEYS) {
    if (!before && after.abuseDetection[key] === undefined) continue;
    moved(THRESHOLD_ROWS[key].label, threshold(before, key), threshold(after, key));
  }
  const onOff = (on: boolean) => (on ? 'on' : 'off');
  moved('Auto-smite', onOff(before?.autoSmiteAbusers ?? false), onOff(after.autoSmiteAbusers));
  return parts.length ? parts.join('; ') : 'No change';
}
