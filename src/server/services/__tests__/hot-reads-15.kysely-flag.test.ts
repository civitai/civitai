import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import type * as PrismaSqlKysely from '~/server/db/prisma-sql-kysely';

// The switch, read synchronously. FLIPT_FEATURE_FLAGS stays real, so the key asserted below is the
// one production evaluates. A client exists, so the gate never starts Flipt itself.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFliptSync: vi.fn(),
  isFlipt: vi.fn(async () => false),
  getFliptClientSync: vi.fn(() => ({})),
  ensureFliptInitialized: vi.fn(async () => undefined),
}));
// The Kysely executor, stubbed: what it returns against what Prisma returns is pinned against a real
// database in hot-reads-15.kysely-parity.test.ts. `isPgInt4` stays real.
vi.mock('~/server/db/prisma-sql-kysely', async (importOriginal) => ({
  ...(await importOriginal<typeof PrismaSqlKysely>()),
  queryPrismaSql: vi.fn(),
}));

import { dbMock, resetSharedMocks } from '~/__tests__/mocks';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { queryPrismaSql } from '~/server/db/prisma-sql-kysely';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { isFliptSync } from '~/server/flipt/client';
import { hotReads15OnFor, resetHotReads15GateForTests } from '~/server/services/hot-reads-15.reads';
import {
  getPagedResourceReviews,
  getRecommendedBy,
  getReviewImageCounts,
} from '~/server/services/resourceReview.service';

/**
 * The review list reads behind `kysely-hot-reads-15`: the flag is evaluated by its key; OFF, each
 * read calls Prisma's `$queryRaw` on dbRead as a tag, as it always did; ON, the same statement goes
 * to `queryPrismaSql` on the replica's Kysely client and Prisma is not called, unless a
 * caller-supplied id is past int4 or not an integer, or a LIMIT/OFFSET is not a safe integer. A
 * missing key or a throwing read is OFF.
 */

const flag = vi.mocked(isFliptSync);
const kyselyQuery = vi.mocked(queryPrismaSql);
const FLAG = 'kysely-hot-reads-15';

// Pairwise distinct, none equal to a limit, an offset or a level.
const VIEWER = 15101;
const MODEL = 15201;
const VERSION = 15301;
const REVIEW_A = 15401;
const REVIEW_B = 15402;
const LEVEL = 7;
const PAST_INT4 = 3_000_000_000;

/** A `Prisma.Sql`, told by shape: the unit setup's `@prisma/client` exports no `Sql` class. */
const isSql = (value: unknown): value is Prisma.Sql =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Array.isArray((value as Prisma.Sql).strings) &&
  Array.isArray((value as Prisma.Sql).values);

/** The SQL text and values of a `$queryRaw` call, in either form. */
function sentStatement(call: unknown[]): Prisma.Sql {
  const [first, ...rest] = call;
  if (isSql(first)) return first;
  return Prisma.sql(first as TemplateStringsArray, ...rest);
}

/** Whether a `$queryRaw` call was made as a tag (`$queryRaw\`...\``). */
const isTagCall = (call: unknown[]) =>
  Array.isArray(call[0]) && Array.isArray((call[0] as unknown as TemplateStringsArray).raw);

/**
 * dbRead's `$queryRaw` calls that read reviews. The viewer's hidden and blocked lists are read
 * through dbRead too, so the calls are told apart by the table.
 */
const reviewReads = () =>
  dbMock.dbRead.$queryRaw.mock.calls.filter((call) =>
    sentStatement(call).text.includes('FROM "ResourceReview" rr')
  );

const poolName = (pool: unknown) =>
  pool === kyselyRead ? 'replica' : pool === kyselyWrite ? 'primary' : 'other';

const turnOn = () => {
  resetHotReads15GateForTests();
  flag.mockReturnValue(true);
};

const pagedInput = (input: Record<string, unknown> = {}) =>
  ({ modelId: MODEL, limit: 2, page: 3, browsingLevel: LEVEL, ...input } as Parameters<
    typeof getPagedResourceReviews
  >[0]['input']);

beforeEach(() => {
  resetSharedMocks();
  installFakeCacheRedis();
  resetHotReads15GateForTests();
  flag.mockReset().mockReturnValue(false);
  kyselyQuery.mockReset().mockResolvedValue([]);
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
  dbMock.dbWrite.$queryRaw.mockResolvedValue([] as never);
});

describe('control', () => {
  it('the routing checks below can tell the clients apart', () => {
    expect(kyselyRead).not.toBe(kyselyWrite);
    expect([poolName(kyselyRead), poolName(kyselyWrite), poolName({})]).toEqual([
      'replica',
      'primary',
      'other',
    ]);
  });
});

describe('hotReads15OnFor', () => {
  it.each<[string, boolean, (number | undefined)[], number[], boolean]>([
    ['OFF, int4 ids', false, [MODEL, VIEWER], [3, 4], false],
    ['ON, int4 ids and integer bounds', true, [MODEL, VIEWER], [3, 4], true],
    ['ON, no viewer', true, [MODEL, undefined], [], true],
    ['ON, an id past int4', true, [MODEL, PAST_INT4], [], false],
    ['ON, an id that is not an integer', true, [1.5], [], false],
    ['ON, an id that is NaN', true, [Number.NaN], [], false],
    ['ON, a bound past int4 (still a bigint)', true, [MODEL], [PAST_INT4], true],
    ['ON, a bound that is not an integer', true, [MODEL], [2.5], false],
    ['ON, a bound past a safe integer', true, [MODEL], [2 ** 60], false],
  ])('%s', (_, on, ids, bounds, expected) => {
    flag.mockReturnValue(on);
    expect(hotReads15OnFor(ids, bounds)).toBe(expected);
    expect(flag.mock.calls).toEqual([[FLAG]]);
  });

  it.each<[string, () => void]>([
    ['a missing key (null)', () => flag.mockReturnValue(null)],
    [
      'a throwing read',
      () =>
        flag.mockImplementation(() => {
          throw new Error('flipt down');
        }),
    ],
  ])('%s reads as OFF', async (_, arrange) => {
    arrange();
    await getRecommendedBy({
      input: { modelId: MODEL, modelVersionId: VERSION, limit: 2, cursor: 1 },
    });
    expect(flag).toHaveBeenCalledTimes(1);
    expect(reviewReads()).toHaveLength(1);
    expect(kyselyQuery).not.toHaveBeenCalled();
  });
});

describe('getPagedResourceReviews', () => {
  it('OFF: the count and the page through dbRead as tags, unchanged', async () => {
    dbMock.dbRead.$queryRaw.mockImplementation((async (...call: unknown[]) =>
      sentStatement(call).text.includes('COUNT(rr.id)') ? [{ count: 0 }] : []) as never);
    await expect(getPagedResourceReviews({ input: pagedInput() })).resolves.toMatchObject({
      items: [],
      totalItems: 0,
    });
    const calls = reviewReads();
    expect(calls).toHaveLength(2);
    expect(calls.every(isTagCall)).toBe(true);
    expect(sentStatement(calls[0]).values).toEqual([MODEL]);
    expect(sentStatement(calls[1]).values).toEqual(['review', MODEL, 2, 4]);
    expect(kyselyQuery).not.toHaveBeenCalled();
  });

  it('ON: the count and the page on the replica pool, Prisma not called', async () => {
    turnOn();
    kyselyQuery.mockImplementation((async (_pool: unknown, statement: Prisma.Sql) =>
      statement.text.includes('COUNT(rr.id)') ? [{ count: 0 }] : []) as never);
    await expect(getPagedResourceReviews({ input: pagedInput() })).resolves.toMatchObject({
      items: [],
      totalItems: 0,
    });
    expect(kyselyQuery.mock.calls.map(([pool]) => poolName(pool))).toEqual(['replica', 'replica']);
    expect(kyselyQuery.mock.calls[1][1].values).toEqual(['review', MODEL, 2, 4]);
    expect(reviewReads()).toHaveLength(0);
  });

  it('ON, pages by hasMore: one extra row read, and no count', async () => {
    turnOn();
    kyselyQuery.mockResolvedValue([]);
    await getPagedResourceReviews({
      input: pagedInput({ modelVersionId: VERSION, writtenOnly: true }),
    });
    expect(kyselyQuery).toHaveBeenCalledTimes(1);
    expect(kyselyQuery.mock.calls[0][1].values.slice(-2)).toEqual([3, 4]);
  });

  it.each<[string, Record<string, unknown>, number | undefined]>([
    ['a version id past int4', { modelVersionId: PAST_INT4 }, undefined],
    ['a model id that is not an integer', { modelId: 1.5 }, undefined],
    ['a limit that is not an integer', { limit: 2.5 }, undefined],
    // A whole limit with a fractional page: only the OFFSET (3 * 0.5) is not an integer.
    ['an offset that is not an integer', { limit: 3, page: 1.5 }, undefined],
    ['a viewer id past int4', {}, PAST_INT4],
  ])('ON, %s: both reads stay on Prisma', async (_, input, userId) => {
    turnOn();
    dbMock.dbRead.$queryRaw.mockImplementation((async (...call: unknown[]) =>
      sentStatement(call).text.includes('COUNT(rr.id)') ? [{ count: 0 }] : []) as never);
    await getPagedResourceReviews({ input: pagedInput(input), userId });
    expect(kyselyQuery).not.toHaveBeenCalled();
    expect(reviewReads()).toHaveLength(2);
  });

  it('ON, a viewer: the viewer id is bound, on Kysely', async () => {
    turnOn();
    kyselyQuery.mockImplementation((async (_pool: unknown, statement: Prisma.Sql) =>
      statement.text.includes('COUNT(rr.id)') ? [{ count: 0 }] : []) as never);
    await getPagedResourceReviews({ input: pagedInput(), userId: VIEWER });
    expect(kyselyQuery.mock.calls[0][1].values).toEqual([MODEL, VIEWER]);
  });
});

describe('getReviewImageCounts', () => {
  it('OFF through dbRead as a tag; ON on the replica pool; no ids, no read', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ id: REVIEW_A, imageCount: 2 }] as never);
    await expect(getReviewImageCounts([REVIEW_A, REVIEW_B], LEVEL)).resolves.toEqual(
      new Map([[REVIEW_A, 2]])
    );
    const [off] = reviewReads();
    expect(isTagCall(off)).toBe(true);
    expect(sentStatement(off).values.at(-1)).toEqual([REVIEW_A, REVIEW_B]);

    turnOn();
    kyselyQuery.mockResolvedValue([{ id: REVIEW_B, imageCount: 1 }]);
    await expect(getReviewImageCounts([REVIEW_A, REVIEW_B], LEVEL)).resolves.toEqual(
      new Map([[REVIEW_B, 1]])
    );
    expect(poolName(kyselyQuery.mock.calls[0][0])).toBe('replica');
    expect(kyselyQuery.mock.calls[0][1].values[0]).toBe(LEVEL);
    expect(reviewReads()).toHaveLength(1);

    await expect(getReviewImageCounts([], LEVEL)).resolves.toEqual(new Map());
    expect(kyselyQuery).toHaveBeenCalledTimes(1);
  });
});

describe('getRecommendedBy', () => {
  const read = (userId?: number, modelVersionId = VERSION) =>
    getRecommendedBy({
      input: { modelId: MODEL, modelVersionId, limit: 2, cursor: 3 },
      userId,
    });

  it('OFF through dbRead as a tag; ON on the replica pool, Prisma not called', async () => {
    await read(VIEWER);
    const [off] = reviewReads();
    expect(isTagCall(off)).toBe(true);
    expect(sentStatement(off).values).toEqual([VERSION, VIEWER, 3, 4]);
    expect(kyselyQuery).not.toHaveBeenCalled();

    turnOn();
    await read(VIEWER);
    expect(poolName(kyselyQuery.mock.calls[0][0])).toBe('replica');
    expect(kyselyQuery.mock.calls[0][1].values).toEqual([VERSION, VIEWER, 3, 4]);
    expect(reviewReads()).toHaveLength(1);
  });

  it.each<[string, number | undefined, number]>([
    ['a viewer id past int4', PAST_INT4, VERSION],
    ['a version id past int4', undefined, PAST_INT4],
  ])('ON, %s: stays on Prisma', async (_, userId, modelVersionId) => {
    turnOn();
    await read(userId, modelVersionId);
    expect(kyselyQuery).not.toHaveBeenCalled();
    expect(reviewReads()).toHaveLength(1);
  });
});
