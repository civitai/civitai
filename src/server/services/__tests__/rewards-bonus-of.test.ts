import { describe, expect, it } from 'vitest';
import { rewardsBonusOf } from '~/server/services/buzz-payout';
import type { ActiveRewardsBonusEvent } from '~/server/services/rewards-bonus-event.service';

/**
 * `rewardsBonusOf` is the site-wide half of `getMultipliersForUser`, served on its own by the
 * edge-cached `buzz.getRewardsBonus` and still folded into the per-user answer. Both read it from
 * here, so the banner and the payout can never disagree about the bonus.
 */

const event = (multiplier: number): ActiveRewardsBonusEvent => ({
  id: 7,
  name: 'Double Buzz',
  description: 'All weekend',
  multiplier,
  articleId: 42,
  bannerLabel: 'DOUBLE BUZZ',
  startsAt: new Date('2026-12-26T00:00:00.000Z'),
  endsAt: new Date('2026-12-28T00:00:00.000Z'),
});

describe('rewardsBonusOf', () => {
  it('is 1x with no event when none is active', () => {
    expect(rewardsBonusOf(null)).toEqual({ globalRewardsBonus: 1, rewardsBonusEvent: null });
  });

  it('reads the stored value as tenths and hands the event back while it pays', () => {
    expect(rewardsBonusOf(event(15))).toEqual({
      globalRewardsBonus: 1.5,
      rewardsBonusEvent: {
        id: 7,
        name: 'Double Buzz',
        description: 'All weekend',
        multiplier: 15,
        articleId: 42,
        bannerLabel: 'DOUBLE BUZZ',
        startsAt: new Date('2026-12-26T00:00:00.000Z'),
        endsAt: new Date('2026-12-28T00:00:00.000Z'),
      },
    });
  });

  it('pays nothing below 1x and at exactly 1x, and then names no event', () => {
    expect(rewardsBonusOf(event(5))).toEqual({ globalRewardsBonus: 1, rewardsBonusEvent: null });
    expect(rewardsBonusOf(event(10))).toEqual({ globalRewardsBonus: 1, rewardsBonusEvent: null });
  });

  it('caps at 5x', () => {
    expect(rewardsBonusOf(event(60)).globalRewardsBonus).toBe(5);
    expect(rewardsBonusOf(event(50)).globalRewardsBonus).toBe(5);
  });

  it('treats a non-finite value as no bonus', () => {
    expect(rewardsBonusOf(event(NaN))).toEqual({ globalRewardsBonus: 1, rewardsBonusEvent: null });
    expect(rewardsBonusOf(event(Infinity))).toEqual({
      globalRewardsBonus: 1,
      rewardsBonusEvent: null,
    });
  });
});
