import { describe, expect, it } from 'vitest';
import type { VoteLimitsSettings } from '$lib/server/knights/vote-limits-config.service';
import { NEW_ORDER_VOTE_LIMIT_DEFAULTS } from '@civitai/shared/new-order-config';
import {
  changedLimitLabels,
  limitCustom,
  limitDefault,
  limitValue,
  resetLimit,
  seedVoteLimits,
  voteLimitsChangeCount,
  voteLimitsErrors,
  voteLimitsFormData,
  voteLimitsSummary,
} from '../vote-limits-draft';

const settings = (overrides: Partial<VoteLimitsSettings> = {}): VoteLimitsSettings => ({
  stored: true,
  limits: { perMinute: 40, perHour: 600, perDay: 3000 },
  ...overrides,
});

const entries = (form: FormData) => Object.fromEntries(form.entries());

describe('seedVoteLimits', () => {
  it('starts from the stored limits, with no changes', () => {
    const seed = settings();
    const draft = seedVoteLimits(seed);
    expect(draft.limits).toEqual({ perMinute: '40', perHour: '600', perDay: '3000' });
    expect(voteLimitsChangeCount(seed, draft)).toBe(0);
  });
});

describe('limitDefault', () => {
  it('shows the shared default with its unit', () => {
    expect(limitDefault('perDay')).toBe('3,000 votes');
  });
});

describe('voteLimitsErrors', () => {
  it('refuses a blank, fractional or zero limit', () => {
    const draft = seedVoteLimits(settings());
    draft.limits.perMinute = '';
    draft.limits.perHour = '1.5';
    draft.limits.perDay = '0';
    const errors = voteLimitsErrors(draft);
    expect(errors.perMinute).toMatch(/whole number/);
    expect(errors.perHour).toMatch(/whole number/);
    expect(errors.perDay).toMatch(/whole number/);
  });
});

describe('voteLimitsFormData', () => {
  it('posts every limit, trimmed and without thousands separators', () => {
    const seed = settings();
    const draft = seedVoteLimits(seed);
    draft.limits.perMinute = ' 50 ';
    draft.limits.perDay = '5,000';
    expect(entries(voteLimitsFormData(draft))).toEqual({
      perMinute: '50',
      perHour: '600',
      perDay: '5000',
    });
    expect(voteLimitsChangeCount(seed, draft)).toBe(2);
  });
});

describe('voteLimitsSummary', () => {
  it('names what moved', () => {
    expect(
      voteLimitsSummary(
        { limits: { perMinute: 40, perHour: 600, perDay: 3000 } },
        { limits: { perMinute: 50, perHour: 600, perDay: 3000 } }
      )
    ).toBe('Votes per minute: 40 to 50');
  });

  it('describes a first save and an unchanged record', () => {
    const fields = { limits: { perMinute: 40, perHour: 600, perDay: 3000 } };
    expect(voteLimitsSummary(null, fields)).toBe(
      'Votes per minute: 40; Votes per hour: 600; Votes per day: 3,000'
    );
    expect(voteLimitsSummary(fields, fields)).toBe('No change');
  });
});

describe('limitValue', () => {
  it('reads a whole number of at least 1, trimmed and without thousands separators', () => {
    expect(limitValue(' 5,000 ')).toBe(5000);
    expect(limitValue('1')).toBe(1);
  });

  it.each(['', '0', '1.5', '-3', 'abc'])('refuses %j', (text) => {
    expect(limitValue(text)).toBeNull();
  });
});

describe('changedLimitLabels', () => {
  it('names the changed limits in row order', () => {
    const seed = settings();
    const draft = seedVoteLimits(seed);
    expect(changedLimitLabels(seed, draft)).toEqual([]);
    draft.limits.perDay = '5,000';
    draft.limits.perMinute = '50';
    draft.limits.perHour = ' 600 ';
    expect(changedLimitLabels(seed, draft)).toEqual(['Votes per minute', 'Votes per day']);
  });
});

describe('limitCustom and resetLimit', () => {
  it('a limit is Custom until it is reset to the shared default', () => {
    const seed = settings({
      limits: { ...NEW_ORDER_VOTE_LIMIT_DEFAULTS, perHour: 900 },
    });
    const draft = seedVoteLimits(seed);
    expect(limitCustom(draft, 'perMinute')).toBe(false);
    expect(limitCustom(draft, 'perHour')).toBe(true);
    resetLimit(draft, 'perHour');
    expect(draft.limits.perHour).toBe(String(NEW_ORDER_VOTE_LIMIT_DEFAULTS.perHour));
    expect(limitCustom(draft, 'perHour')).toBe(false);
  });

  it('a default typed with a thousands separator is not Custom', () => {
    const draft = seedVoteLimits(settings());
    draft.limits.perDay = '3,000';
    expect(limitCustom(draft, 'perDay')).toBe(false);
  });
});
