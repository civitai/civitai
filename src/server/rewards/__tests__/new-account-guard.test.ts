import type * as PromClient from '~/server/prom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Automated new accounts farming engagement rewards: signing up, then within seconds following,
// reacting and claiming the daily boost for Blue Buzz. Two rules stop it — a reaction burst right
// after signup makes the account rewards-ineligible, and an email-only account earns no engagement
// reward until it is a day old. Driven through the real reward definitions, so the wiring of each
// reward to its rule is under test too.

const h = vi.hoisted(() => ({
  createBuzzTransactionMany: vi.fn(async () => ({ transactions: [{}], conflicts: [] })),
  getMultipliersForUser: vi.fn(async () => ({ rewardsMultiplier: 1 })),
  createNotification: vi.fn(async () => undefined),
}));

vi.mock('~/server/clickhouse/client', () => ({
  clickhouse: {
    insert: vi.fn(async () => undefined),
    $query: vi.fn(async () => []),
    query: vi.fn(async () => ({ json: async () => [] })),
  },
}));

vi.mock('~/server/prom/client', async (importOriginal) => ({
  ...(await importOriginal<typeof PromClient>()),
  rewardFailedCounter: { inc: vi.fn() },
  rewardGivenCounter: { inc: vi.fn() },
  clickhouseFailSoftCounter: { inc: vi.fn() },
  userUpdateCounter: { inc: vi.fn() },
}));

vi.mock('~/server/services/buzz-payout', () => ({
  createBuzzTransactionMany: (...args: any[]) => h.createBuzzTransactionMany(...args),
  getTransactionByExternalId: vi.fn(async () => null),
  getMultipliersForUser: (...args: any[]) => h.getMultipliersForUser(...args),
}));

vi.mock('~/server/notifications/client', () => ({
  notifications: { createNotification: (...args: any[]) => h.createNotification(...args) },
}));

import { dailyBoostReward } from '~/server/rewards/active/dailyBoost.reward';
import { encouragementReward } from '~/server/rewards/active/encouragement.reward';
import { firstDailyFollowReward } from '~/server/rewards/active/firstDailyFollow.reward';
import { invalidateRewardConfigCache } from '~/server/rewards/reward-config';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

const NOW = new Date('2026-06-15T12:00:00Z').getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const USER = 7;
const OTHER_USER = 99;

type Account = {
  ageMs: number;
  oauth: boolean;
  eligibility?: 'Eligible' | 'Ineligible' | 'Protected';
};
const givenAccount = ({ ageMs, oauth, eligibility = 'Eligible' }: Account) => {
  dbMock.dbRead.user.findMany.mockResolvedValue([
    {
      id: USER,
      createdAt: new Date(NOW - ageMs),
      rewardsEligibility: eligibility,
      accounts: oauth ? [{ id: 1 }] : [],
    },
  ]);
  dbMock.dbWrite.user.findMany.mockResolvedValue([
    {
      id: USER,
      createdAt: new Date(NOW - ageMs),
      rewardsEligibility: eligibility,
      accounts: oauth ? [{ id: 1 }] : [],
    },
  ]);
};

const react = (entityId: number) =>
  encouragementReward.apply({ type: 'image', reactorId: USER, entityId, ownerId: OTHER_USER });
const reactTimes = async (count: number) => {
  for (let i = 1; i <= count; i++) await react(1000 + i);
};

/** Blue Buzz paid to USER, per transaction, in order. */
const paid = () =>
  h.createBuzzTransactionMany.mock.calls
    .flatMap((args: any[]) => args[0] ?? [])
    .filter((tx: any) => tx.toAccountId === USER)
    .map((tx: any) => tx.amount);

const flaggedIneligible = () =>
  dbMock.dbWrite.user.updateMany.mock.calls.filter(
    (args: any[]) => args[0]?.data?.rewardsEligibility === 'Ineligible'
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  invalidateRewardConfigCache();
  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null);
  dbMock.dbWrite.user.updateMany.mockClear();
  dbMock.dbWrite.user.updateMany.mockResolvedValue({ count: 1 });
  dbMock.dbWrite.$executeRaw.mockClear();
  h.getMultipliersForUser.mockResolvedValue({ rewardsMultiplier: 1 });

  // The on-demand cap script with no prior entries: it grants the effective award it is handed.
  redisMock.redis.eval.mockImplementation(async (_script: string, opts: any) =>
    Number(opts.arguments[2])
  );
  const counters = new Map<string, number>();
  redisMock.redis.incrBy.mockImplementation(async (key: string, by: number) => {
    counters.set(key, (counters.get(key) ?? 0) + by);
    return counters.get(key);
  });
  redisMock.redis.ttl.mockResolvedValue(300);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('signup reaction burst', () => {
  it('pays the first 19 reactions in the first minutes and flags the account on the 20th, paying it nothing', async () => {
    givenAccount({ ageMs: 1 * MINUTE, oauth: true });

    await reactTimes(19);
    expect(paid()).toEqual(Array(19).fill(2));
    expect(flaggedIneligible()).toHaveLength(0);

    await react(2000);

    expect(paid()).toHaveLength(19);
    expect(flaggedIneligible()).toHaveLength(1);
    // Conditional on the account still being Eligible: a moderator's Protected is never overridden.
    expect(flaggedIneligible()[0][0].where).toEqual({ id: USER, rewardsEligibility: 'Eligible' });
    expect(h.createNotification).toHaveBeenCalledTimes(1);
    expect(h.createNotification.mock.calls[0][0]).toMatchObject({
      userId: USER,
      details: { message: 'Your Buzz rewards have been disabled due to suspicious activity.' },
    });
    // The ModActivity row, attributed to the system actor.
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledTimes(1);
    expect(dbMock.dbWrite.$executeRaw.mock.calls[0]).toContain(-1);
  });

  it('does not count reactions made after the first five minutes', async () => {
    givenAccount({ ageMs: 6 * MINUTE, oauth: true });

    await reactTimes(25);

    expect(paid()).toEqual(Array(25).fill(2));
    expect(flaggedIneligible()).toHaveLength(0);
  });

  it('never flags a Protected account', async () => {
    givenAccount({ ageMs: 1 * MINUTE, oauth: false, eligibility: 'Protected' });

    await reactTimes(25);

    expect(flaggedIneligible()).toHaveLength(0);
    expect(h.createNotification).not.toHaveBeenCalled();
    // Protected is exempt from the new-account hold too.
    expect(paid()).toEqual(Array(25).fill(2));
  });

  it('sends nothing when the account turned Protected after it was cached', async () => {
    givenAccount({ ageMs: 1 * MINUTE, oauth: true });
    dbMock.dbWrite.user.updateMany.mockResolvedValue({ count: 0 });

    await reactTimes(20);

    expect(h.createNotification).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('new-account hold on engagement rewards', () => {
  const engage = async () => {
    await firstDailyFollowReward.apply({ userId: USER, followingId: OTHER_USER });
    await dailyBoostReward.apply({ userId: USER });
    await react(3000);
  };

  it('pays nothing to an email-only account inside its first day', async () => {
    givenAccount({ ageMs: 23 * HOUR, oauth: false });

    await engage();

    expect(paid()).toEqual([]);
  });

  it('advertises the daily boost at 0 to an email-only account inside its first day', async () => {
    givenAccount({ ageMs: 23 * HOUR, oauth: false });

    const details = await dailyBoostReward.getUserRewardDetails(USER);

    expect(details).toMatchObject({ awardAmount: 0 });
  });

  it('pays an email-only account once it is a day old', async () => {
    givenAccount({ ageMs: 25 * HOUR, oauth: false });

    await engage();

    expect(paid()).toEqual([10, 25, 2]);
  });

  it('pays an account that signed up with a sign-in provider inside its first day', async () => {
    givenAccount({ ageMs: 1 * HOUR, oauth: true });

    await engage();

    expect(paid()).toEqual([10, 25, 2]);
  });
});
