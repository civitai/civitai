import { describe, expect, it } from 'vitest';
import { DAILY } from './config';
import {
  advanceStreak,
  grantWeeklyShield,
  liveStreak,
  newPlayerState,
  shieldCoveredDay,
  shieldCoversToday,
  streakAfterReset,
  voidStreak,
  type StreakState,
} from './streak';

// 2026-12-14 is a Monday.
const state = (over: Partial<StreakState> = {}): StreakState => ({
  streak: 0,
  lastWatchDay: null,
  shields: 0,
  shieldWeek: '2026-12-14',
  ...over,
});

describe('newPlayerState', () => {
  it('starts with the weekly shield for the week of the first vote', () => {
    expect(newPlayerState('2026-12-17')).toEqual({
      streak: 0,
      lastWatchDay: null,
      shields: DAILY.startingShields,
      shieldWeek: '2026-12-14',
    });
  });
});

describe('grantWeeklyShield', () => {
  it('grants one shield when a new ISO week has begun', () => {
    expect(grantWeeklyShield(state({ shields: 0 }), '2026-12-21', 1)).toMatchObject({
      shields: 1,
      shieldWeek: '2026-12-21',
    });
  });

  it('grants nothing inside the same week', () => {
    const same = state({ shields: 0 });
    expect(grantWeeklyShield(same, '2026-12-20', 1)).toEqual(same);
  });

  it('does not stockpile beyond the cap, however many weeks passed', () => {
    expect(grantWeeklyShield(state({ shields: 0 }), '2027-02-01', 1).shields).toBe(1);
    expect(grantWeeklyShield(state({ shields: 1 }), '2026-12-28', 1).shields).toBe(1);
  });

  it('stacks one shield a week up to the rank cap', () => {
    expect(grantWeeklyShield(state({ shields: 1 }), '2026-12-21', 3).shields).toBe(2);
    expect(grantWeeklyShield(state({ shields: 0 }), '2027-02-01', 2).shields).toBe(2);
    expect(grantWeeklyShield(state({ shields: 3 }), '2026-12-28', 3).shields).toBe(3);
  });

  it('trims shields above the cap, whether or not a week passed', () => {
    expect(grantWeeklyShield(state({ shields: 3 }), '2026-12-16', 1)).toEqual(
      state({ shields: 1 })
    );
    expect(grantWeeklyShield(state({ shields: 3 }), '2026-12-21', 1).shields).toBe(1);
  });

  it('gives a rank with no shields none', () => {
    expect(grantWeeklyShield(state({ shields: 1 }), '2026-12-21', 0).shields).toBe(0);
  });
});

describe('advanceStreak', () => {
  it('starts a streak at 1 on the first Watch', () => {
    expect(advanceStreak(state(), '2026-12-15', 1)).toMatchObject({
      streak: 1,
      lastWatchDay: '2026-12-15',
      shieldUsed: false,
    });
  });

  it('grows on consecutive days', () => {
    const next = advanceStreak(state({ streak: 4, lastWatchDay: '2026-12-15' }), '2026-12-16', 1);
    expect(next).toMatchObject({ streak: 5, shieldUsed: false });
  });

  it('resets to 1 after a missed day with no shield', () => {
    const next = advanceStreak(state({ streak: 4, lastWatchDay: '2026-12-15' }), '2026-12-17', 1);
    expect(next).toMatchObject({ streak: 1, shields: 0, shieldUsed: false });
  });

  it('spends a shield to cover exactly one missed day', () => {
    const next = advanceStreak(
      state({ streak: 4, lastWatchDay: '2026-12-15', shields: 1 }),
      '2026-12-17',
      1
    );
    expect(next).toMatchObject({ streak: 5, shields: 0, shieldUsed: true });
  });

  it('does not cover two missed days, and keeps the shield', () => {
    const next = advanceStreak(
      state({ streak: 4, lastWatchDay: '2026-12-15', shields: 1 }),
      '2026-12-18',
      1
    );
    expect(next).toMatchObject({ streak: 1, shields: 1, shieldUsed: false });
  });

  it('counts a shield granted by the week the Watch lands in', () => {
    const next = advanceStreak(
      state({ streak: 3, lastWatchDay: '2026-12-19', shields: 0, shieldWeek: '2026-12-14' }),
      '2026-12-21',
      1
    );
    expect(next).toMatchObject({
      streak: 4,
      shields: 0,
      shieldUsed: true,
      shieldWeek: '2026-12-21',
    });
  });
});

describe('liveStreak', () => {
  it('is the stored streak while today or yesterday was the last Watch', () => {
    expect(liveStreak(state({ streak: 3, lastWatchDay: '2026-12-15' }), '2026-12-15', 1)).toBe(3);
    expect(liveStreak(state({ streak: 3, lastWatchDay: '2026-12-15' }), '2026-12-16', 1)).toBe(3);
  });

  it('is 0 once a day was missed and no shield will cover it', () => {
    expect(liveStreak(state({ streak: 3, lastWatchDay: '2026-12-15' }), '2026-12-17', 1)).toBe(0);
  });

  it('survives one missed day while a shield is available', () => {
    expect(
      liveStreak(state({ streak: 3, lastWatchDay: '2026-12-15', shields: 1 }), '2026-12-17', 1)
    ).toBe(3);
    expect(
      liveStreak(state({ streak: 3, lastWatchDay: '2026-12-15', shields: 1 }), '2026-12-18', 1)
    ).toBe(0);
  });
});

describe('shieldCoversToday', () => {
  const alive = state({ streak: 3, lastWatchDay: '2026-12-15', shields: 1 });

  it('is true when missing today would be covered by the shield', () => {
    expect(shieldCoversToday(alive, '2026-12-16', 1)).toBe(true);
  });

  it('is false without a shield, or with no streak', () => {
    expect(shieldCoversToday({ ...alive, shields: 0 }, '2026-12-16', 1)).toBe(false);
    expect(shieldCoversToday(state({ shields: 1 }), '2026-12-16', 1)).toBe(false);
  });

  it('is false when the shield is already covering yesterday', () => {
    expect(shieldCoversToday(alive, '2026-12-17', 1)).toBe(false);
  });

  it('counts only shields the rank can hold', () => {
    expect(shieldCoversToday(alive, '2026-12-16', 0)).toBe(false);
  });

  it('counts a shield the new week grants', () => {
    expect(
      shieldCoversToday(
        state({ streak: 3, lastWatchDay: '2026-12-20', shields: 0 }),
        '2026-12-21',
        1
      )
    ).toBe(true);
  });
});

describe('shieldCoveredDay', () => {
  it('names the latest one-day gap inside the running streak', () => {
    expect(shieldCoveredDay(['2026-12-16', '2026-12-15', '2026-12-13', '2026-12-11'], 4)).toBe(
      '2026-12-14'
    );
  });

  it('ignores a gap before the running streak began', () => {
    expect(shieldCoveredDay(['2026-12-16', '2026-12-15', '2026-12-13'], 2)).toBeNull();
    expect(shieldCoveredDay(['2026-12-16', '2026-12-13'], 2)).toBeNull();
  });

  it('finds nothing in an unbroken run', () => {
    expect(shieldCoveredDay(['2026-12-16', '2026-12-15', '2026-12-14'], 3)).toBeNull();
    expect(shieldCoveredDay([], 3)).toBeNull();
  });
});

describe('voidStreak', () => {
  it('ends the streak and keeps the shields', () => {
    expect(voidStreak(state({ streak: 7, lastWatchDay: '2026-12-15', shields: 1 }))).toEqual(
      state({ streak: 0, lastWatchDay: null, shields: 1 })
    );
  });
});

describe('streakAfterReset', () => {
  const live = state({ streak: 4, lastWatchDay: '2026-12-16', shields: 1 });

  it('keeps a streak whose last Watch came after the reset day', () => {
    expect(streakAfterReset(live, new Date('2026-12-15T10:00:00Z'), null)).toEqual(live);
  });

  it('voids a streak whose last Watch came before the reset day, keeping shields', () => {
    expect(streakAfterReset(live, new Date('2026-12-17T01:00:00Z'), null)).toEqual({
      ...live,
      streak: 0,
      lastWatchDay: null,
    });
  });

  it('on the reset day itself, judges by when that Watch was completed', () => {
    const reset = new Date('2026-12-16T12:00:00Z');

    expect(streakAfterReset(live, reset, new Date('2026-12-16T09:00:00Z'))).toMatchObject({
      streak: 0,
      lastWatchDay: null,
    });
    expect(streakAfterReset(live, reset, new Date('2026-12-16T13:00:00Z'))).toEqual(live);
  });

  it('leaves a player who has never finished a Watch alone', () => {
    const fresh = state();

    expect(streakAfterReset(fresh, new Date('2026-12-17T00:00:00Z'), null)).toEqual(fresh);
  });
});
