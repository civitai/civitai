import { describe, expect, it } from 'vitest';
import type { VoteLimitsSettings } from '$lib/server/knights/vote-limits-config.service';
import {
  needsSmiteConfirm,
  seedVoteLimits,
  thresholdDefault,
  voteLimitsChangeCount,
  voteLimitsErrors,
  voteLimitsFormData,
  voteLimitsSummary,
} from '../vote-limits-draft';

const settings = (overrides: Partial<VoteLimitsSettings> = {}): VoteLimitsSettings => ({
  stored: true,
  limits: { perMinute: 40, perHour: 600, perDay: 3000 },
  abuseDetection: {},
  autoSmiteAbusers: false,
  ...overrides,
});

const entries = (form: FormData) => Object.fromEntries(form.entries());

describe('seedVoteLimits', () => {
  it('starts from the stored limits, the stored thresholds only, and the switch', () => {
    const seed = settings({ abuseDetection: { minTotalRatings: 25 }, autoSmiteAbusers: true });
    const draft = seedVoteLimits(seed);
    expect(draft.limits).toEqual({ perMinute: '40', perHour: '600', perDay: '3000' });
    expect(draft.thresholds.minTotalRatings).toEqual({ text: '25', reset: false });
    expect(draft.thresholds.smiteDominantPct).toEqual({ text: '', reset: false });
    expect(draft.autoSmite).toBe(true);
    expect(voteLimitsChangeCount(seed, draft)).toBe(0);
  });
});

describe('thresholdDefault', () => {
  it('shows the shared default with the unit the box shows', () => {
    expect(thresholdDefault('smiteDominantPct')).toBe('100%');
    expect(thresholdDefault('minTotalRatings')).toBe('10 ratings');
    expect(thresholdDefault('smiteMaxUniqueRatings')).toBe('1 level');
  });
});

describe('voteLimitsErrors', () => {
  it('refuses a blank, fractional or zero limit', () => {
    const seed = settings();
    const draft = seedVoteLimits(seed);
    draft.limits.perMinute = '';
    draft.limits.perHour = '1.5';
    draft.limits.perDay = '0';
    const errors = voteLimitsErrors(seed, draft);
    expect(errors.perMinute).toMatch(/whole number/);
    expect(errors.perHour).toMatch(/whole number/);
    expect(errors.perDay).toMatch(/whole number/);
  });

  it('refuses a stored threshold emptied without a reset, and one outside the shared bounds', () => {
    const seed = settings({ abuseDetection: { minTotalRatings: 25 } });
    const draft = seedVoteLimits(seed);
    draft.thresholds.minTotalRatings.text = ' ';
    draft.thresholds.smiteDominantPct.text = '40';
    const errors = voteLimitsErrors(seed, draft);
    expect(errors.minTotalRatings).toMatch(/reset/i);
    expect(errors.smiteDominantPct).toBe('Enter 50 to 100.');
  });

  it('accepts a blank threshold that is not stored, and a reset one', () => {
    const seed = settings({ abuseDetection: { minTotalRatings: 25 } });
    const draft = seedVoteLimits(seed);
    draft.thresholds.minTotalRatings = { text: '', reset: true };
    expect(Object.values(voteLimitsErrors(seed, draft)).filter(Boolean)).toEqual([]);
  });
});

describe('voteLimitsFormData', () => {
  it('posts every limit and the switch, changed thresholds, resets and the confirmation', () => {
    const seed = settings({ abuseDetection: { minTotalRatings: 25, havingDominantPct: 20 } });
    const draft = seedVoteLimits(seed);
    draft.limits.perMinute = ' 50 ';
    draft.thresholds.minTotalRatings = { text: '', reset: true };
    draft.thresholds.smiteDominantPct.text = '90';
    draft.autoSmite = true;
    expect(entries(voteLimitsFormData(seed, draft, true))).toEqual({
      perMinute: '50',
      perHour: '600',
      perDay: '3000',
      autoSmiteAbusers: 'true',
      'default.minTotalRatings': 'true',
      smiteDominantPct: '90',
      confirmSmite: 'true',
    });
    expect(voteLimitsChangeCount(seed, draft)).toBe(4);
  });
});

describe('needsSmiteConfirm', () => {
  it('asks when auto-smite turns on', () => {
    const seed = settings();
    const draft = seedVoteLimits(seed);
    expect(needsSmiteConfirm(seed, draft)).toBe(false);
    draft.autoSmite = true;
    expect(needsSmiteConfirm(seed, draft)).toBe(true);
  });

  it('asks when any threshold changes while auto-smite is on, a reset included', () => {
    const seed = settings({ autoSmiteAbusers: true, abuseDetection: { minTotalRatings: 25 } });
    const draft = seedVoteLimits(seed);
    draft.limits.perDay = '5000';
    expect(needsSmiteConfirm(seed, draft)).toBe(false);
    draft.thresholds.minTotalRatings = { text: '', reset: true };
    expect(needsSmiteConfirm(seed, draft)).toBe(true);
  });

  it('does not ask for a threshold change while auto-smite stays off', () => {
    const seed = settings();
    const draft = seedVoteLimits(seed);
    draft.thresholds.havingAvgPerMinute.text = '5';
    expect(needsSmiteConfirm(seed, draft)).toBe(false);
  });
});

describe('voteLimitsSummary', () => {
  it('names what moved, an unset threshold by its default', () => {
    expect(
      voteLimitsSummary(
        {
          limits: { perMinute: 40, perHour: 600, perDay: 3000 },
          abuseDetection: { minTotalRatings: 25 },
          autoSmiteAbusers: false,
        },
        {
          limits: { perMinute: 50, perHour: 600, perDay: 3000 },
          abuseDetection: { smiteDominantPct: 90 },
          autoSmiteAbusers: true,
        }
      )
    ).toBe(
      'Votes per minute: 40 to 50; Minimum ratings to flag: 25 ratings to Default (10 ratings); Smite at dominant share: Default (100%) to 90%; Auto-smite: off to on'
    );
  });

  it('describes a first save and an unchanged record', () => {
    const fields = {
      limits: { perMinute: 40, perHour: 600, perDay: 3000 },
      abuseDetection: {},
      autoSmiteAbusers: false,
    };
    expect(voteLimitsSummary(null, fields)).toBe(
      'Votes per minute: 40; Votes per hour: 600; Votes per day: 3,000; Auto-smite: off'
    );
    expect(voteLimitsSummary(fields, fields)).toBe('No change');
  });
});
