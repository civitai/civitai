import { describe, expect, it } from 'vitest';
import {
  CHALLENGE_ENTRY_HOUSE_CUT,
  CHALLENGE_MIN_ENTRY_FEE,
  getEntryPoolContribution,
} from '~/shared/constants/challenge.constants';
import { getUsageLimitDef, resolveUsageLimitValues } from '~/shared/constants/usage-limits';

describe('challenge constants', () => {
  it('resolves tier active-challenge limits (fib), defaulting to 1', () => {
    const def = getUsageLimitDef('challenges.active');
    const limit = (tier: string | null | undefined) => resolveUsageLimitValues(def, { tier }).limit;
    expect(limit('free')).toBe(1);
    expect(limit('bronze')).toBe(2);
    expect(limit('silver')).toBe(3);
    expect(limit('gold')).toBe(5);
    expect(limit('founder')).toBe(2);
    expect(limit(undefined)).toBe(1);
    expect(limit(null)).toBe(1);
    expect(limit('mystery')).toBe(1);
  });

  it('nets the house cut out of the entry-fee pool contribution', () => {
    expect(getEntryPoolContribution(CHALLENGE_MIN_ENTRY_FEE)).toBe(
      CHALLENGE_MIN_ENTRY_FEE - CHALLENGE_ENTRY_HOUSE_CUT
    );
    expect(getEntryPoolContribution(CHALLENGE_ENTRY_HOUSE_CUT)).toBe(0);
    expect(getEntryPoolContribution(10)).toBe(0); // below the cut → clamps to 0, never negative
  });
});
