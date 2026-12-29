import type * as BuzzPackage from '@civitai/buzz';
import type * as PromClient from '~/server/prom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// Automated new accounts farming engagement rewards right after signup. Driven through the real
// reward definitions, so the wiring of each reward to the rule is under test too. The rule and its
// runtime-config thresholds are the decision in PR #13017; these cases inject their own values.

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
import { rewardAccountCache } from '~/server/redis/caches';
import setRewardsEligibilityHandler from '~/server/api-routes/mod/set-rewards-eligibility';
import { env } from '~/env/server';
import {
  invalidateSignupBurstConfig,
  recordSignupImageReaction,
  SIGNUP_BURST_CONFIG_KEY,
} from '~/server/rewards/new-account-guard';
import { clickhouse } from '~/server/clickhouse/client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

const NOW = new Date('2026-06-15T12:00:00Z').getTime();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const USER = 7;
const OTHER_USER = 99;
const MODERATOR = 5;
/** Arbitrary burst config for these tests; production's lives in the KeyValue row, not the code. */
const BURST = { images: 7, windowMs: 11 * MINUTE };

/** Answers the signup burst's KeyValue row with `row` (null: no row; 'read fails': rejects), every other key with none. */
const givenBurstConfig = (row: { value: unknown } | null | 'read fails') => {
  dbMock.dbRead.keyValue.findUnique.mockImplementation(async (args: any) => {
    if (args?.where?.key !== SIGNUP_BURST_CONFIG_KEY) return null;
    if (row === 'read fails') throw new Error('db down');
    return row;
  });
};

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

/** The rows each `metricExcludedUsers` insert wrote: what takes an account out of reaction metrics. */
const metricExclusions = () =>
  vi
    .mocked(clickhouse!.insert)
    .mock.calls.map(([args]) => args as { table: string; values: unknown })
    .filter((args) => args.table === 'metricExcludedUsers')
    .map((args) => args.values);

/** Each ModActivity row's [actor, activity], in order (the first and third `trackModActivity` SQL values; the second is entityType). */
const modActivities = () =>
  dbMock.dbWrite.$executeRaw.mock.calls.map((args: unknown[]) => [args[1], args[3]]);

/** Backs the cache layer with a real store, so what one read or refresh writes, the next one sees. */
const useCacheStore = () => {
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
};

let sets: Map<string, Set<string>>;
/** The signup image set's SADD, reached through `sAddWithExpireGe`'s script. */
let signupSAdd: Mock<(key: string, member: string, ttl?: string) => Promise<number>>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  invalidateRewardConfigCache();
  invalidateSignupBurstConfig();
  givenBurstConfig({ value: BURST });
  vi.mocked(notifications.createNotification).mockImplementation(h.createNotification);
  dbMock.dbWrite.user.updateMany.mockClear();
  dbMock.dbWrite.user.updateMany.mockResolvedValue({ count: 1 });
  dbMock.dbWrite.$executeRaw.mockClear();
  vi.mocked(clickhouse!.insert).mockReset();
  vi.mocked(clickhouse!.insert).mockResolvedValue(undefined as never);
  // No live exclusion unless a test says otherwise (also drops any unconsumed once-values).
  vi.mocked(clickhouse!.$query).mockReset();
  vi.mocked(clickhouse!.$query).mockResolvedValue([] as never);

  // The on-demand reward script: the first grant per (user, reward, key) pays the effective award
  // it is handed, a repeat is "already awarded" (-1). The cap is not modelled.
  const granted = new Set<string>();
  redisMock.redis.eval.mockImplementation(async (script: string, opts: any) => {
    if (script.includes("redis.call('SADD'"))
      return signupSAdd(opts.keys[0], opts.arguments[0], opts.arguments[1]);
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
  redisMock.redis.del.mockImplementation(async (key: string) => (sets.delete(key) ? 1 : 0));
  // A cold cache on every read, unless a test installs a store.
  redisMock.redis.packed.mGet.mockImplementation(async (keys: string[]) => keys.map(() => null));
  redisMock.redis.packed.set.mockResolvedValue('OK');
  dbMock.dbWrite.user.findUnique.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('signup reaction burst', () => {
  const N = BURST.images;

  it('pays the images before the Nth in the window and flags the account on the Nth, paying it nothing', async () => {
    givenAccount({ ageMs: 1 * MINUTE });

    await reactTimes(N - 1);
    expect(paid()).toEqual(Array(N - 1).fill(2));
    expect(flaggedIneligible()).toHaveLength(0);

    await react(2000);

    expect(paid()).toHaveLength(N - 1);
    expect(flaggedIneligible()).toHaveLength(1);
    // Conditional on the account still being Eligible: a moderator's Protected is never overridden.
    expect(flaggedIneligible()[0][0].where).toEqual({ id: USER, rewardsEligibility: 'Eligible' });
    // The ModActivity rows, attributed to the system actor: the flag, then the metric exclusion.
    expect(modActivities()).toEqual([
      [-1, 'setRewardsEligibility'],
      [-1, 'reactionAbuseExclude'],
    ]);
  });

  // Policy (#13061): a burst-flagged account is also dropped from reaction metrics, not only rewards.
  it('excludes the account from reaction metrics once, on the reaction that flags it', async () => {
    givenAccount({ ageMs: 1 * MINUTE });

    await reactTimes(N - 1);
    expect(metricExclusions()).toEqual([]);

    await react(2000);
    expect(metricExclusions()).toEqual([
      [{ userId: USER, reason: 'auto: signup burst', active: 1 }],
    ]);

    // Its next image in the window, now that the account reads Ineligible.
    givenAccount({ ageMs: 2 * MINUTE, eligibility: 'Ineligible' });
    await react(2001);
    expect(metricExclusions()).toHaveLength(1);
  });

  it('flags but leaves an account another exclusion already covers, keeping that reason', async () => {
    givenAccount({ ageMs: 1 * MINUTE });
    vi.mocked(clickhouse!.$query).mockResolvedValue([
      { active: 1, reason: 'manual: reaction ring' },
    ] as never);

    await reactTimes(N);

    expect(flaggedIneligible()).toHaveLength(1);
    // Writing the burst reason over it would let a later moderator re-enable lift that exclusion too.
    expect(metricExclusions()).toEqual([]);
  });

  it('still withholds the reward and keeps the flag when the metric exclusion fails', async () => {
    givenAccount({ ageMs: 1 * MINUTE });
    vi.mocked(clickhouse!.insert).mockImplementation(async (args) => {
      if (args.table === 'metricExcludedUsers') throw new Error('clickhouse down');
      return undefined as never;
    });
    await reactTimes(N - 1);

    await expect(recordSignupImageReaction(USER, 2000)).resolves.toBe(true);

    expect(metricExclusions()).toHaveLength(1);
    expect(flaggedIneligible()).toHaveLength(1);
    expect(paid()).toHaveLength(N - 1);
    // The failure is not swallowed silently: it is the only trace that this account still counts.
    expect(
      loggingMock.logToAxiom.mock.calls.filter(
        ([row]: any[]) => row?.message === 'Signup burst metric exclusion failed'
      )
    ).toEqual([[expect.objectContaining({ type: 'warning', userId: USER })]]);
  });

  it('expires the image set when the window ends, in seconds', async () => {
    // 1m30.5s into the window: the set lives for the rest of it, rounded up to a whole second.
    givenAccount({ ageMs: 90_500 });

    await react(1);

    expect(signupSAdd.mock.calls[0][2]).toBe('570');
  });

  it('tells the user nothing when it flags the account', async () => {
    givenAccount({ ageMs: 1 * MINUTE });

    await reactTimes(N);

    expect(flaggedIneligible()).toHaveLength(1);
    expect(h.createNotification).not.toHaveBeenCalled();
  });

  it('counts each image once, however many times it is reacted to', async () => {
    givenAccount({ ageMs: 1 * MINUTE });
    const images = N - 1;

    // Many reactions on fewer than N images: toggling off and on, and a different emoji each time.
    for (let round = 0; round < 5; round++)
      for (let image = 1; image <= images; image++) await react(image);

    expect(flaggedIneligible()).toHaveLength(0);
    expect(paid()).toEqual(Array(images).fill(2));
    expect(metricExclusions()).toEqual([]);
  });

  it.each(['post', 'article', 'comment'] as const)(
    'does not count reactions to a %s',
    async (type) => {
      givenAccount({ ageMs: 1 * MINUTE });

      await reactTimes(N + 5, type);

      expect(flaggedIneligible()).toHaveLength(0);
      expect(paid()).toEqual(Array(N + 5).fill(2));
    }
  );

  it.each([
    ['at the end of the window', BURST.windowMs],
    ['past the window', BURST.windowMs + MINUTE],
  ])('does not count images reacted to by an account %s', async (_label, ageMs) => {
    givenAccount({ ageMs });

    await reactTimes(N + 5);

    expect(paid()).toEqual(Array(N + 5).fill(2));
    expect(flaggedIneligible()).toHaveLength(0);
    expect(signupSAdd).not.toHaveBeenCalled();
  });

  it('never flags a Protected account', async () => {
    givenAccount({ ageMs: 1 * MINUTE, eligibility: 'Protected' });

    await reactTimes(N + 5);

    expect(flaggedIneligible()).toHaveLength(0);
    expect(paid()).toEqual(Array(N + 5).fill(2));
    expect(metricExclusions()).toEqual([]);
  });

  it('does not exclude again an account that is already Ineligible', async () => {
    givenAccount({ ageMs: 1 * MINUTE, eligibility: 'Ineligible' });

    await reactTimes(N + 5);

    expect(flaggedIneligible()).toHaveLength(0);
    expect(metricExclusions()).toEqual([]);
  });

  it('pays, and runs nothing else, when the account turned Protected after it was cached', async () => {
    givenAccount({ ageMs: 1 * MINUTE });
    dbMock.dbWrite.user.updateMany.mockResolvedValue({ count: 0 });
    dbMock.dbWrite.user.findUnique.mockResolvedValue({ rewardsEligibility: 'Protected' });

    await reactTimes(N + 1);

    expect(paid()).toEqual(Array(N + 1).fill(2));
    expect(h.createNotification).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    expect(metricExclusions()).toEqual([]);
  });

  it('pays nothing when a concurrent reaction already flagged the account', async () => {
    givenAccount({ ageMs: 1 * MINUTE });
    dbMock.dbWrite.user.updateMany.mockResolvedValue({ count: 0 });
    dbMock.dbWrite.user.findUnique.mockResolvedValue({ rewardsEligibility: 'Ineligible' });

    await reactTimes(N + 1);

    expect(paid()).toEqual(Array(N - 1).fill(2));
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    // The reaction whose write flagged it already excluded it; this one wrote nothing.
    expect(metricExclusions()).toEqual([]);
  });

  it('counts a brand-new account the replica has not caught up with yet', async () => {
    // A real cache store, so a not-found marker written on the first miss would be served after.
    useCacheStore();
    dbMock.dbRead.user.findMany.mockResolvedValueOnce([]);
    givenAccount({ ageMs: 1 * MINUTE });

    await react(999);
    await reactTimes(N);

    expect(flaggedIneligible()).toHaveLength(1);
  });

  it('pays as usual when the image set cannot be reached', async () => {
    givenAccount({ ageMs: 1 * MINUTE });
    signupSAdd.mockRejectedValue(new Error('redis down'));

    await reactTimes(N + 5);

    expect(paid()).toEqual(Array(N + 5).fill(2));
    expect(flaggedIneligible()).toHaveLength(0);
  });

  it('rewrites the cached account when it flags it, and when a moderator changes it', async () => {
    useCacheStore();
    givenAccount({ ageMs: 1 * MINUTE }); // the replica, which keeps answering Eligible
    const primaryAnswers = (rewardsEligibility: string) =>
      dbMock.dbWrite.user.findMany.mockResolvedValue([
        { id: USER, createdAt: new Date(NOW - MINUTE), rewardsEligibility },
      ]);
    const cached = async () => (await rewardAccountCache.fetch([USER]))[USER]?.rewardsEligibility;

    expect(await cached()).toBe('Eligible');
    primaryAnswers('Ineligible');
    await reactTimes(N);
    expect(flaggedIneligible()).toHaveLength(1);
    expect(await cached()).toBe('Ineligible');

    primaryAnswers('Eligible');
    await setRewardsEligibility({
      userId: USER,
      eligibility: 'Eligible',
      actorId: MODERATOR,
      location: 'api:mod/set-rewards-eligibility',
    });
    expect(await cached()).toBe('Eligible');
  });

  it('does not flag again an account a moderator re-enabled, on its next image in the window', async () => {
    givenAccount({ ageMs: 1 * MINUTE });
    await reactTimes(N);
    expect(flaggedIneligible()).toHaveLength(1);

    await setRewardsEligibility({
      userId: USER,
      eligibility: 'Eligible',
      actorId: MODERATOR,
      location: 'api:mod/set-rewards-eligibility',
    });
    await react(3000);

    expect(flaggedIneligible()).toHaveLength(1);
    expect(paid()).toEqual(Array(N).fill(2));
  });

  const liveExclusion = (row: { active: number; reason: string } | null) =>
    vi.mocked(clickhouse!.$query).mockResolvedValueOnce((row ? [row] : []) as never);
  const moderatorSets = (eligibility: 'Eligible' | 'Protected' | 'Ineligible') =>
    setRewardsEligibility({
      userId: USER,
      eligibility,
      actorId: MODERATOR,
      location: 'api:mod/set-rewards-eligibility',
    });

  it.each(['Eligible', 'Protected'] as const)(
    'lifts the burst rule’s metric exclusion when a moderator sets the account %s',
    async (eligibility) => {
      liveExclusion({ active: 1, reason: 'auto: signup burst' });

      await moderatorSets(eligibility);

      expect(metricExclusions()).toEqual([[{ userId: USER, reason: 'unexclude', active: 0 }]]);
      expect(modActivities()).toEqual([
        [MODERATOR, 'reactionAbuseUnexclude'],
        [MODERATOR, 'setRewardsEligibility'],
      ]);
    }
  );

  it.each([
    ['another exclusion is live', { active: 1, reason: 'manual: reaction ring' }],
    ['the burst exclusion was already lifted', { active: 0, reason: 'unexclude' }],
    ['there is no exclusion row', null],
  ])('lifts nothing on a moderator re-enable when %s', async (_label, row) => {
    liveExclusion(row);

    await moderatorSets('Eligible');

    expect(metricExclusions()).toEqual([]);
  });

  it('does not look for an exclusion when a moderator sets the account Ineligible, or the system does', async () => {
    await moderatorSets('Ineligible');
    await setRewardsEligibility({
      userId: USER,
      eligibility: 'Eligible',
      actorId: -1,
      location: 'test',
    });

    expect(clickhouse!.$query).not.toHaveBeenCalled();
    expect(metricExclusions()).toEqual([]);
  });

  it('still re-enables the account, and says so, when the exclusion cannot be read', async () => {
    vi.mocked(clickhouse!.$query).mockRejectedValueOnce(new Error('clickhouse down'));

    await expect(moderatorSets('Eligible')).resolves.toBe(true);

    expect(metricExclusions()).toEqual([]);
    expect(
      loggingMock.logToAxiom.mock.calls.filter(
        ([row]: any[]) => row?.message === 'Signup burst metric exclusion not lifted'
      )
    ).toEqual([[expect.objectContaining({ type: 'warning', userId: USER })]]);
  });

  it('does not hold up the re-enable on a stalled exclusion read', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.mocked(clickhouse!.$query).mockReturnValueOnce(new Promise(() => undefined) as never);

    const done = moderatorSets('Eligible');
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(done).resolves.toBe(true);
    expect(metricExclusions()).toEqual([]);
    expect(
      loggingMock.logToAxiom.mock.calls.filter(
        ([row]: any[]) => row?.message === 'Signup burst metric exclusion lift timed out'
      )
    ).toHaveLength(1);
  });

  const burstOffLogs = () =>
    loggingMock.logToAxiom.mock.calls.filter(
      ([row]: any[]) => row?.message === 'Signup burst rule is off'
    );

  it.each([
    ['there is no config row', null],
    ['the config row does not parse', { value: { images: N } }],
    ['the config row cannot be read', 'read fails' as const],
  ])('is off, pays as usual and says so once, when %s', async (_label, row) => {
    givenBurstConfig(row);
    givenAccount({ ageMs: 1 * MINUTE });

    await reactTimes(N + 5);

    expect(paid()).toEqual(Array(N + 5).fill(2));
    expect(flaggedIneligible()).toHaveLength(0);
    expect(signupSAdd).not.toHaveBeenCalled();
    expect(burstOffLogs()).toHaveLength(1);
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
