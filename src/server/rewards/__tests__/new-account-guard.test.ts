import type * as BuzzPackage from '@civitai/buzz';
import type * as PromClient from '~/server/prom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Automated new accounts farming engagement rewards: signing up, then within seconds reacting to
// image after image for Blue Buzz. Reacting to 20 distinct images in an account's first five minutes
// makes it rewards-ineligible, silently. Driven through the real reward definitions, so the wiring of
// each reward to the rule is under test too. The 20-image / five-minute thresholds pin the decision in
// PR #13017.

type Transaction = { toAccountId: number; amount: number };

const h = vi.hoisted(() => ({
  createTransactions: vi.fn(async (transactions: Transaction[]) => ({
    transactions: transactions.map(() => 'tx'),
    conflicts: [] as string[],
  })),
  createNotification: vi.fn(async (_row: Record<string, unknown>) => undefined),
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

// The Buzz ledger; notifications go to setup.ts's client stub, answered per test below.
vi.mock('@civitai/buzz', async (importOriginal) => ({
  ...(await importOriginal<typeof BuzzPackage>()),
  createBuzzClient: () => ({ createTransactions: h.createTransactions }),
}));

import { dailyBoostReward } from '~/server/rewards/active/dailyBoost.reward';
import { encouragementReward } from '~/server/rewards/active/encouragement.reward';
import { firstDailyFollowReward } from '~/server/rewards/active/firstDailyFollow.reward';
import { invalidateRewardConfigCache } from '~/server/rewards/reward-config';
import { notifications } from '~/server/notifications/client';
import { setRewardsEligibility } from '~/server/services/rewards-eligibility.service';
import setRewardsEligibilityHandler from '~/server/api-routes/mod/set-rewards-eligibility';
import { env } from '~/env/server';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

const NOW = new Date('2026-06-15T12:00:00Z').getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const USER = 7;
const OTHER_USER = 99;
const MODERATOR = 5;

type Account = { ageMs: number; eligibility?: 'Eligible' | 'Ineligible' | 'Protected' };
const givenAccount = ({ ageMs, eligibility = 'Eligible' }: Account) => {
  dbMock.dbRead.user.findMany.mockResolvedValue([
    { id: USER, createdAt: new Date(NOW - ageMs), rewardsEligibility: eligibility },
  ]);
};

type EntityType = 'image' | 'post' | 'article' | 'comment';
const react = (entityId: number, type: EntityType = 'image') =>
  encouragementReward.apply({ type, reactorId: USER, entityId, ownerId: OTHER_USER });
/** Reacts to `count` distinct entities of `type`. */
const reactTimes = async (count: number, type: EntityType = 'image') => {
  for (let i = 1; i <= count; i++) await react(1000 + i, type);
};

/** Blue Buzz paid to USER, per transaction, in order. */
const paid = () =>
  h.createTransactions.mock.calls
    .flatMap(([transactions]) => transactions)
    .filter((tx) => tx.toAccountId === USER)
    .map((tx) => tx.amount);

const flaggedIneligible = () =>
  dbMock.dbWrite.user.updateMany.mock.calls.filter(
    (args: any[]) => args[0]?.data?.rewardsEligibility === 'Ineligible'
  );

let sets: Map<string, Set<string>>;
/** The signup image set's SADD, reached through `sAddWithExpireGe`'s script. */
let signupSAdd: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  invalidateRewardConfigCache();
  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null);
  vi.mocked(notifications.createNotification).mockImplementation(h.createNotification);
  dbMock.dbWrite.user.updateMany.mockClear();
  dbMock.dbWrite.user.updateMany.mockResolvedValue({ count: 1 });
  dbMock.dbWrite.$executeRaw.mockClear();

  // The on-demand reward script: the first grant per (user, reward, key) pays the effective award
  // it is handed, a repeat is "already awarded" (-1). The cap is not modelled.
  const granted = new Set<string>();
  redisMock.redis.eval.mockImplementation(async (script: string, opts: any) => {
    if (script.includes("redis.call('SADD'")) return signupSAdd(opts.keys[0], opts.arguments[0]);
    const [hashField, cacheKey, award] = opts.arguments;
    if (granted.has(`${hashField}|${cacheKey}`)) return -1;
    granted.add(`${hashField}|${cacheKey}`);
    return Number(award);
  });
  sets = new Map();
  signupSAdd = vi.fn(async (key: string, member: string) => {
    const set = sets.get(key) ?? new Set<string>();
    sets.set(key, set);
    const added = set.has(member) ? 0 : 1;
    set.add(member);
    return added;
  });
  redisMock.redis.sCard.mockImplementation(async (key: string) => sets.get(key)?.size ?? 0);
  // A cold cache on every read, unless a test installs a store.
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) => keys.map(() => null));
  redisMock.redis.packed.set.mockResolvedValue('OK');
  dbMock.dbWrite.user.findUnique.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('signup reaction burst', () => {
  it('pays the first 19 images in the first minutes and flags the account on the 20th, paying it nothing', async () => {
    givenAccount({ ageMs: 1 * MINUTE });

    await reactTimes(19);
    expect(paid()).toEqual(Array(19).fill(2));
    expect(flaggedIneligible()).toHaveLength(0);

    await react(2000);

    expect(paid()).toHaveLength(19);
    expect(flaggedIneligible()).toHaveLength(1);
    // Conditional on the account still being Eligible: a moderator's Protected is never overridden.
    expect(flaggedIneligible()[0][0].where).toEqual({ id: USER, rewardsEligibility: 'Eligible' });
    // The ModActivity row, attributed to the system actor.
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledTimes(1);
    expect(dbMock.dbWrite.$executeRaw.mock.calls[0]).toContain(-1);
  });

  it('tells the user nothing when it flags the account', async () => {
    givenAccount({ ageMs: 1 * MINUTE });

    await reactTimes(20);

    expect(flaggedIneligible()).toHaveLength(1);
    expect(h.createNotification).not.toHaveBeenCalled();
  });

  it('counts each image once, however many times it is reacted to', async () => {
    givenAccount({ ageMs: 1 * MINUTE });

    // 25 reactions on 5 images: toggling off and on, and a different emoji each time.
    for (let round = 0; round < 5; round++)
      for (let image = 1; image <= 5; image++) await react(image);

    expect(flaggedIneligible()).toHaveLength(0);
    expect(paid()).toEqual([2, 2, 2, 2, 2]);
  });

  it.each(['post', 'article', 'comment'] as const)(
    'does not count reactions to a %s',
    async (type) => {
      givenAccount({ ageMs: 1 * MINUTE });

      await reactTimes(25, type);

      expect(flaggedIneligible()).toHaveLength(0);
      expect(paid()).toEqual(Array(25).fill(2));
    }
  );

  it.each([5 * MINUTE, 6 * MINUTE])(
    'does not count images reacted to by an account %i ms old',
    async (ageMs) => {
      givenAccount({ ageMs });

      await reactTimes(25);

      expect(paid()).toEqual(Array(25).fill(2));
      expect(flaggedIneligible()).toHaveLength(0);
      expect(signupSAdd).not.toHaveBeenCalled();
    }
  );

  it('never flags a Protected account', async () => {
    givenAccount({ ageMs: 1 * MINUTE, eligibility: 'Protected' });

    await reactTimes(25);

    expect(flaggedIneligible()).toHaveLength(0);
    expect(paid()).toEqual(Array(25).fill(2));
  });

  it('pays, and runs nothing else, when the account turned Protected after it was cached', async () => {
    givenAccount({ ageMs: 1 * MINUTE });
    dbMock.dbWrite.user.updateMany.mockResolvedValue({ count: 0 });
    dbMock.dbWrite.user.findUnique.mockResolvedValue({ rewardsEligibility: 'Protected' });

    await reactTimes(21);

    expect(paid()).toEqual(Array(21).fill(2));
    expect(h.createNotification).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('pays nothing when a concurrent reaction already flagged the account', async () => {
    givenAccount({ ageMs: 1 * MINUTE });
    dbMock.dbWrite.user.updateMany.mockResolvedValue({ count: 0 });
    dbMock.dbWrite.user.findUnique.mockResolvedValue({ rewardsEligibility: 'Ineligible' });

    await reactTimes(21);

    expect(paid()).toEqual(Array(19).fill(2));
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('counts a brand-new account the replica has not caught up with yet', async () => {
    // A real cache store, so a not-found marker written on the first miss would be served after.
    const store = new Map<string, unknown>();
    redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) =>
      keys.map((key) => store.get(key) ?? null)
    );
    redisMock.redis.packed.set.mockImplementation(
      async (key: string, value: unknown, opts?: { NX?: boolean }) => {
        if (opts?.NX && store.has(key)) return null;
        store.set(key, value);
        return 'OK';
      }
    );
    dbMock.dbRead.user.findMany.mockResolvedValueOnce([]);
    givenAccount({ ageMs: 1 * MINUTE });

    await react(999);
    await reactTimes(20);

    expect(flaggedIneligible()).toHaveLength(1);
  });

  it('pays as usual when the image set cannot be reached', async () => {
    givenAccount({ ageMs: 1 * MINUTE });
    signupSAdd.mockRejectedValue(new Error('redis down'));

    await reactTimes(25);

    expect(paid()).toEqual(Array(25).fill(2));
    expect(flaggedIneligible()).toHaveLength(0);
  });
});

describe("a new account's other engagement rewards", () => {
  it('pays a one-hour-old account its follow, daily boost and reaction rewards', async () => {
    givenAccount({ ageMs: 1 * HOUR });

    await firstDailyFollowReward.apply({ userId: USER, followingId: OTHER_USER });
    await dailyBoostReward.apply({ userId: USER });
    await react(3000);

    expect(paid()).toEqual([10, 25, 2]);
  });

  it('advertises the full daily boost to a one-minute-old account', async () => {
    givenAccount({ ageMs: 1 * MINUTE });

    const details = await dailyBoostReward.getUserRewardDetails(USER);

    expect(details).toMatchObject({ awardAmount: 25 });
  });
});

describe('a moderator changing rewards eligibility', () => {
  it('still tells the user', async () => {
    await setRewardsEligibility({
      userId: USER,
      eligibility: 'Ineligible',
      actorId: MODERATOR,
      location: 'api:mod/set-rewards-eligibility',
    });

    expect(h.createNotification).toHaveBeenCalledTimes(1);
    expect(h.createNotification.mock.calls[0][0]).toMatchObject({
      userId: USER,
      details: { message: 'Your Buzz rewards have been disabled due to suspicious activity.' },
    });
    expect(dbMock.dbWrite.$executeRaw.mock.calls[0]).toContain(MODERATOR);
  });

  /** POSTs to /api/mod/set-rewards-eligibility with the webhook token; returns status and body. */
  const post = async (body: Record<string, unknown>) => {
    const state = { status: 0, body: undefined as unknown };
    const res = {
      status: (code: number) => ((state.status = code), res),
      json: (json: unknown) => ((state.body = json), res),
      setHeader: () => undefined,
      on: () => undefined,
    };
    await (setRewardsEligibilityHandler as (req: unknown, res: unknown) => Promise<unknown>)(
      {
        method: 'POST',
        query: { token: env.WEBHOOK_TOKEN },
        body,
        headers: {},
        url: '/api/mod/set-rewards-eligibility',
        socket: {},
      },
      res
    );
    return state;
  };

  it('answers 404 for an unknown user, telling and recording nothing', async () => {
    dbMock.dbWrite.user.updateMany.mockResolvedValue({ count: 0 });

    const res = await post({ userId: 404404, eligibility: 'Ineligible', modId: MODERATOR });

    expect(res.status).toBe(404);
    expect(h.createNotification).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('sets a known user, recording the moderator as the actor', async () => {
    const res = await post({ userId: USER, eligibility: 'Ineligible', modId: MODERATOR });

    expect(res).toEqual({ status: 200, body: { eligibility: 'Ineligible', userId: USER } });
    expect(flaggedIneligible()[0][0].where).toEqual({ id: USER });
    expect(dbMock.dbWrite.$executeRaw.mock.calls[0]).toContain(MODERATOR);
  });
});
