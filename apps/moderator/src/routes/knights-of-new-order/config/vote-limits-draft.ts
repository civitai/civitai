import {
  isLimit,
  NEW_ORDER_VOTE_LIMIT_DEFAULTS,
  NEW_ORDER_VOTE_LIMIT_KEYS,
  NEW_ORDER_VOTE_LIMIT_LABELS,
  type NewOrderVoteLimitKey,
} from '@civitai/shared/new-order-config';
import type { VoteLimitsSettings } from '$lib/server/knights/vote-limits-config.service';
import { cleanInt } from './number-text';

export type LimitKey = NewOrderVoteLimitKey;
type VoteLimitsFields = Omit<VoteLimitsSettings, 'stored'>;

export const LIMIT_KEYS = NEW_ORDER_VOTE_LIMIT_KEYS;

export const LIMIT_ROWS: Record<LimitKey, { label: string; description: string }> = {
  perMinute: {
    label: NEW_ORDER_VOTE_LIMIT_LABELS.perMinute,
    description: 'Most votes one player can cast in a minute.',
  },
  perHour: {
    label: NEW_ORDER_VOTE_LIMIT_LABELS.perHour,
    description: 'Most votes one player can cast in an hour.',
  },
  perDay: {
    label: NEW_ORDER_VOTE_LIMIT_LABELS.perDay,
    description: 'Most votes one player can cast in a UTC day.',
  },
};

const count = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 20 });

export const limitDefault = (key: LimitKey) => `${count(NEW_ORDER_VOTE_LIMIT_DEFAULTS[key])} votes`;

export type VoteLimitsDraft = { limits: Record<LimitKey, string> };

export function seedVoteLimits(settings: VoteLimitsSettings): VoteLimitsDraft {
  return {
    limits: Object.fromEntries(
      LIMIT_KEYS.map((key) => [key, String(settings.limits[key])])
    ) as VoteLimitsDraft['limits'],
  };
}

/** The limit a box holds, or null when it is not a whole number of at least 1 (a blank box included, never 0). */
export function limitValue(text: string): number | null {
  const cleaned = cleanInt(text);
  if (!/^\d+$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return isLimit(value) ? value : null;
}

const limitChanged = (settings: VoteLimitsSettings, draft: VoteLimitsDraft, key: LimitKey) =>
  cleanInt(draft.limits[key]) !== String(settings.limits[key]);

export const changedLimitLabels = (settings: VoteLimitsSettings, draft: VoteLimitsDraft) =>
  LIMIT_KEYS.filter((key) => limitChanged(settings, draft, key)).map(
    (key) => LIMIT_ROWS[key].label
  );

export const voteLimitsChangeCount = (settings: VoteLimitsSettings, draft: VoteLimitsDraft) =>
  changedLimitLabels(settings, draft).length;

/** Whether a row's badge says Custom: the box holds something other than the shared default. */
export const limitCustom = (draft: VoteLimitsDraft, key: LimitKey) =>
  cleanInt(draft.limits[key]) !== String(NEW_ORDER_VOTE_LIMIT_DEFAULTS[key]);

/** A limit has no stored "default": reset types the shared default in, and the save writes it. */
export const resetLimit = (draft: VoteLimitsDraft, key: LimitKey) => {
  draft.limits[key] = String(NEW_ORDER_VOTE_LIMIT_DEFAULTS[key]);
};

/** Inline messages per box. A blank box is an error, never a 0: every limit is required. */
export function voteLimitsErrors(draft: VoteLimitsDraft): Record<LimitKey, string | null> {
  const errors = {} as Record<LimitKey, string | null>;
  for (const key of LIMIT_KEYS)
    errors[key] =
      limitValue(draft.limits[key]) === null ? 'Enter a whole number of at least 1.' : null;
  return errors;
}

export function voteLimitsFormData(draft: VoteLimitsDraft): FormData {
  const form = new FormData();
  for (const key of LIMIT_KEYS) form.set(key, cleanInt(draft.limits[key]));
  return form;
}

/** What a recorded change moved, in the section's words. `before` is null for the first save. */
export function voteLimitsSummary(
  before: VoteLimitsFields | null,
  after: VoteLimitsFields | null
): string {
  if (!after) return 'Cleared';
  const parts: string[] = [];
  for (const key of LIMIT_KEYS) {
    const a = before ? count(before.limits[key]) : '';
    const b = count(after.limits[key]);
    if (!before) parts.push(`${LIMIT_ROWS[key].label}: ${b}`);
    else if (a !== b) parts.push(`${LIMIT_ROWS[key].label}: ${a} to ${b}`);
  }
  return parts.length ? parts.join('; ') : 'No change';
}
