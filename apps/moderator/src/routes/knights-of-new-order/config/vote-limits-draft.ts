import {
  NEW_ORDER_VOTE_LIMIT_DEFAULTS,
  type NewOrderVoteLimits,
} from '@civitai/shared/new-order-config';
import type { VoteLimitsSettings } from '$lib/server/knights/vote-limits-config.service';

export type LimitKey = keyof NewOrderVoteLimits;
type VoteLimitsFields = Omit<VoteLimitsSettings, 'stored'>;

export const LIMIT_KEYS: LimitKey[] = ['perMinute', 'perHour', 'perDay'];

export const LIMIT_ROWS: Record<LimitKey, { label: string; description: string }> = {
  perMinute: {
    label: 'Votes per minute',
    description: 'Most votes one player can cast in a minute.',
  },
  perHour: { label: 'Votes per hour', description: 'Most votes one player can cast in an hour.' },
  perDay: { label: 'Votes per day', description: 'Most votes one player can cast in a UTC day.' },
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

const limitText = (text: string) => text.trim().replaceAll(',', '');

const limitChanged = (settings: VoteLimitsSettings, draft: VoteLimitsDraft, key: LimitKey) =>
  limitText(draft.limits[key]) !== String(settings.limits[key]);

export const voteLimitsChangeCount = (settings: VoteLimitsSettings, draft: VoteLimitsDraft) =>
  LIMIT_KEYS.filter((key) => limitChanged(settings, draft, key)).length;

/** Inline messages per box. A blank box is an error, never a 0: every limit is required. */
export function voteLimitsErrors(draft: VoteLimitsDraft): Record<LimitKey, string | null> {
  const errors = {} as Record<LimitKey, string | null>;
  for (const key of LIMIT_KEYS)
    errors[key] = /^[1-9]\d*$/.test(limitText(draft.limits[key]))
      ? null
      : 'Enter a whole number of at least 1.';
  return errors;
}

export function voteLimitsFormData(draft: VoteLimitsDraft): FormData {
  const form = new FormData();
  for (const key of LIMIT_KEYS) form.set(key, limitText(draft.limits[key]));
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
