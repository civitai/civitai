import { describe, expect, it } from 'vitest';
import {
  mergeNewOrderConfig,
  NEW_ORDER_ABUSE_DETECTION_DEFAULTS,
  NEW_ORDER_SMITE_MAX_UNIQUE_RATINGS_LIMIT,
  NEW_ORDER_VOTE_LIMIT_DEFAULTS,
  newOrderConfigPatchSchema,
} from '../new-order-config';

const accepts = (patch: unknown) => newOrderConfigPatchSchema.safeParse(patch).success;

describe('newOrderConfigPatchSchema', () => {
  it('accepts every default it would fall back to', () => {
    expect(accepts({ ...NEW_ORDER_VOTE_LIMIT_DEFAULTS })).toBe(true);
    expect(accepts({ abuseDetection: { ...NEW_ORDER_ABUSE_DETECTION_DEFAULTS } })).toBe(true);
  });

  it.each([
    ['a zero limit', { perMinute: 0 }],
    ['a fractional limit', { perHour: 1.5 }],
    ['a smite share of 0', { abuseDetection: { smiteDominantPct: 0 } }],
    ['a smite share under half', { abuseDetection: { smiteDominantPct: 49 } }],
    ['a flag share of 0', { abuseDetection: { havingDominantPct: 0 } }],
    ['a share over 100', { abuseDetection: { havingDominantPct: 101 } }],
    ['a rate of 0 per minute', { abuseDetection: { havingAvgPerMinute: 0 } }],
    ['no minimum ratings', { abuseDetection: { minTotalRatings: 0 } }],
    [
      'a unique-ratings cap above the limit',
      { abuseDetection: { smiteMaxUniqueRatings: NEW_ORDER_SMITE_MAX_UNIQUE_RATINGS_LIMIT + 1 } },
    ],
    ['a unique-ratings cap of 3', { abuseDetection: { smiteMaxUniqueRatings: 3 } }],
    ['a pool weight list of the wrong length', { poolQuotas: { Knight: [1, 2] } }],
  ])('rejects %s', (_label, patch) => {
    expect(accepts(patch)).toBe(false);
  });

  it('accepts the strictest values a moderator could still mean', () => {
    expect(
      accepts({
        abuseDetection: {
          smiteDominantPct: 50,
          havingDominantPct: 1,
          smiteMaxUniqueRatings: NEW_ORDER_SMITE_MAX_UNIQUE_RATINGS_LIMIT,
        },
      })
    ).toBe(true);
  });
});

describe('mergeNewOrderConfig', () => {
  it('writes all three limits when the stored config has none', () => {
    expect(mergeNewOrderConfig(null, { autoSmiteAbusers: true })).toEqual({
      ...NEW_ORDER_VOTE_LIMIT_DEFAULTS,
      autoSmiteAbusers: true,
    });
    expect(mergeNewOrderConfig({ perMinute: 10 }, {})).toEqual({
      perMinute: 10,
      perHour: NEW_ORDER_VOTE_LIMIT_DEFAULTS.perHour,
      perDay: NEW_ORDER_VOTE_LIMIT_DEFAULTS.perDay,
    });
  });

  it('keeps keys it does not know and merges nested objects one level deep', () => {
    const stored = {
      perMinute: 40,
      perHour: 600,
      perDay: 4500,
      abuseThreshold: 1000,
      linkDetection: { on: true },
      abuseDetection: { minTotalRatings: 100, smiteDominantPct: 95 },
      poolQuotas: { Acolyte: [1, 1, 1] },
    };
    expect(
      mergeNewOrderConfig(stored, {
        perDay: 5000,
        abuseDetection: { smiteDominantPct: 98 },
        poolQuotas: { Knight: [2, 2, 2] },
      })
    ).toEqual({
      ...stored,
      perDay: 5000,
      abuseDetection: { minTotalRatings: 100, smiteDominantPct: 98 },
      poolQuotas: { Acolyte: [1, 1, 1], Knight: [2, 2, 2] },
    });
  });

  it('removes the abuse thresholds it is told to clear, so the scan falls back to its default', () => {
    expect(
      mergeNewOrderConfig(
        {
          ...NEW_ORDER_VOTE_LIMIT_DEFAULTS,
          abuseDetection: { minTotalRatings: 100, smiteDominantPct: 95 },
        },
        { abuseDetection: { smiteDominantPct: 97 } },
        { clearAbuseDetection: ['minTotalRatings'] }
      ).abuseDetection
    ).toEqual({ smiteDominantPct: 97 });
  });

  it('does not change the stored object it was given', () => {
    const stored = { perMinute: 40, abuseDetection: { minTotalRatings: 100 } };
    mergeNewOrderConfig(stored, { abuseDetection: { minTotalRatings: 50 } });
    expect(stored).toEqual({ perMinute: 40, abuseDetection: { minTotalRatings: 100 } });
  });
});
