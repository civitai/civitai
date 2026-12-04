import { describe, expect, it } from 'vitest';
import {
  asObject,
  isLimit,
  mergeNewOrderConfig,
  NEW_ORDER_ABUSE_DETECTION_DEFAULTS,
  NEW_ORDER_SMITE_MAX_UNIQUE_RATINGS_LIMIT,
  NEW_ORDER_VOTE_LIMIT_DEFAULTS,
  NEW_ORDER_VOTE_LIMIT_KEYS,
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

  it('does not change the stored object it was given', () => {
    const stored = { perMinute: 40, abuseDetection: { minTotalRatings: 100 } };
    mergeNewOrderConfig(stored, { abuseDetection: { minTotalRatings: 50 } });
    expect(stored).toEqual({ perMinute: 40, abuseDetection: { minTotalRatings: 100 } });
  });
});

describe('vote-limit rule', () => {
  it('lists every limit the defaults carry', () => {
    expect([...NEW_ORDER_VOTE_LIMIT_KEYS].sort()).toEqual(
      Object.keys(NEW_ORDER_VOTE_LIMIT_DEFAULTS).sort()
    );
  });

  it('accepts only whole numbers of at least 1', () => {
    expect(isLimit(1)).toBe(true);
    expect(isLimit(3000)).toBe(true);
    for (const value of [0, -1, 1.5, '40', null, undefined, Number.NaN])
      expect(isLimit(value)).toBe(false);
  });

  it('reads only plain objects', () => {
    expect(asObject({ perMinute: 5 })).toEqual({ perMinute: 5 });
    for (const value of [null, undefined, [1], 'x', 3]) expect(asObject(value)).toEqual({});
  });
});
