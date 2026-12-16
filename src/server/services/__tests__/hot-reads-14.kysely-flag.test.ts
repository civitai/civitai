import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import type * as PrismaSqlKysely from '~/server/db/prisma-sql-kysely';

// The switch, read synchronously. FLIPT_FEATURE_FLAGS stays real, so the key asserted below is the
// one production evaluates. A client exists, so the gate never starts Flipt itself. `isFlipt`
// (async: the frame cache's negative-entry switch) answers off.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFliptSync: vi.fn(),
  isFlipt: vi.fn(async () => false),
  getFliptClientSync: vi.fn(() => ({})),
  ensureFliptInitialized: vi.fn(async () => undefined),
}));
// The Kysely executor, stubbed: what it returns against what Prisma returns is pinned against a real
// database in hot-reads-14.kysely-parity.test.ts. `isPgInt4` stays real.
vi.mock('~/server/db/prisma-sql-kysely', async (importOriginal) => ({
  ...(await importOriginal<typeof PrismaSqlKysely>()),
  queryPrismaSql: vi.fn(),
}));

import { dbMock, resetSharedMocks } from '~/__tests__/mocks';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { queryPrismaSql } from '~/server/db/prisma-sql-kysely';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { isFliptSync } from '~/server/flipt/client';
import {
  cosmeticEntityCaches,
  eventDecorationEntityCaches,
  userImageVideoCountCache,
  userModelCountCache,
  userModelCountSfwCache,
  userPostCountPublicCache,
} from '~/server/redis/caches';
import {
  collectionPermissionsStatement,
  getUserCollectionPermissionsByIds,
} from '~/server/services/collection.service';
import {
  hotReads14OnForId,
  resetHotReads14GateForTests,
  runHotRead14ForIds,
} from '~/server/services/hot-reads-14.reads';
import { getModelPaidAccessGates } from '~/server/services/paid-access.service';
import { getStickerBalances } from '~/server/services/sticker.service';

/**
 * The six reads behind `kysely-hot-reads-14`: the flag is evaluated by its key; OFF, each read calls
 * Prisma's `$queryRaw` on the client it always used, in the form it always used (a tag or a
 * `Prisma.Sql`), with every id it was given; ON, the same statement goes to `queryPrismaSql` on the
 * matching Kysely client (the primary for dbWrite), with ids past int4 left out, and Prisma is not
 * called. A missing key or a throwing read is OFF.
 */

const flag = vi.mocked(isFliptSync);
const kyselyQuery = vi.mocked(queryPrismaSql);
const FLAG = 'kysely-hot-reads-14';

// Pairwise distinct.
const USER = 16101;
const USER_2 = 16102;
const MODEL = 16201;
const COLLECTION = 16301;
const IMAGE = 16401;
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

const poolName = (pool: unknown) =>
  pool === kyselyRead ? 'replica' : pool === kyselyWrite ? 'primary' : 'other';

const turnOn = () => {
  resetHotReads14GateForTests();
  flag.mockReturnValue(true);
};

beforeEach(() => {
  resetSharedMocks();
  installFakeCacheRedis();
  resetHotReads14GateForTests();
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
    expect(dbMock.dbRead).not.toBe(dbMock.dbWrite);
  });
});

describe('runHotRead14ForIds', () => {
  const build = (ids: number[]) => Prisma.sql`SELECT ${Prisma.join(ids)} AS a, ${'x'} AS b`;

  it('OFF: every id, through the client as a tag; the flag read by its key', async () => {
    await runHotRead14ForIds(dbMock.dbRead as never, [USER, PAST_INT4], build, 'tag');
    expect(flag.mock.calls).toEqual([[FLAG]]);
    const [call] = dbMock.dbRead.$queryRaw.mock.calls;
    expect(isTagCall(call)).toBe(true);
    expect(sentStatement(call).text).toBe('SELECT $1,$2 AS a, $3 AS b');
    expect(sentStatement(call).values).toEqual([USER, PAST_INT4, 'x']);
    expect(kyselyQuery).not.toHaveBeenCalled();
  });

  it("OFF, 'sql': the statement object to the client", async () => {
    await runHotRead14ForIds(dbMock.dbWrite as never, [USER], build, 'sql');
    const [call] = dbMock.dbWrite.$queryRaw.mock.calls;
    expect(isSql(call[0])).toBe(true);
    expect(call).toHaveLength(1);
  });

  it.each<[string, 'dbRead' | 'dbWrite', () => unknown]>([
    ['the replica', 'dbRead', () => kyselyRead],
    ['the primary', 'dbWrite', () => kyselyWrite],
  ])(
    'ON: the int4 ids to Kysely on the pool matching %s, Prisma not called',
    async (_, client, pool) => {
      turnOn();
      kyselyQuery.mockResolvedValue([{ a: 1 }]);
      await expect(
        runHotRead14ForIds(dbMock[client] as never, [USER, PAST_INT4], build, 'tag')
      ).resolves.toEqual([{ a: 1 }]);
      expect(kyselyQuery).toHaveBeenCalledTimes(1);
      expect(kyselyQuery.mock.calls[0][0]).toBe(pool());
      expect(kyselyQuery.mock.calls[0][1].values).toEqual([USER, 'x']);
      expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
      expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
    }
  );

  it('ON: no statement when every id is past int4', async () => {
    turnOn();
    await expect(
      runHotRead14ForIds(dbMock.dbRead as never, [PAST_INT4], build, 'tag')
    ).resolves.toEqual([]);
    expect(kyselyQuery).not.toHaveBeenCalled();
    expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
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
    await runHotRead14ForIds(dbMock.dbRead as never, [USER], build, 'tag');
    expect(flag).toHaveBeenCalledTimes(1);
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(1);
    expect(kyselyQuery).not.toHaveBeenCalled();
  });
});

describe('hotReads14OnForId', () => {
  it.each<[string, boolean, number | undefined, boolean]>([
    ['OFF, an int4 id', false, USER, false],
    ['ON, an int4 id', true, USER, true],
    ['ON, no id', true, undefined, true],
    ['ON, an id past int4', true, PAST_INT4, false],
  ])('%s', (_, on, id, expected) => {
    flag.mockReturnValue(on);
    expect(hotReads14OnForId(id)).toBe(expected);
    expect(flag.mock.calls).toEqual([[FLAG]]);
  });

  // Both single-id readers go through the helper: an id past int4 keeps each on Prisma when ON.
  it.each<[string, (id: number) => Promise<unknown>]>([
    ['getStickerBalances', (id) => getStickerBalances(id)],
    [
      'getUserCollectionPermissionsByIds',
      (id) => getUserCollectionPermissionsByIds({ ids: [COLLECTION], userId: id }),
    ],
  ])('%s: a user id past int4 stays on Prisma ON', async (_, read) => {
    turnOn();
    await read(PAST_INT4);
    expect(kyselyQuery).not.toHaveBeenCalled();
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(1);
    expect(sentStatement(dbMock.dbRead.$queryRaw.mock.calls[0]).values).toContain(PAST_INT4);

    await read(USER);
    expect(kyselyQuery).toHaveBeenCalledTimes(1);
    expect(kyselyQuery.mock.calls[0][0]).toBe(kyselyRead);
  });
});

describe('the readers', () => {
  it('user content counts: a miss reads the replica, a refresh the primary, replica-only stays', async () => {
    await userModelCountSfwCache.fetch([USER, PAST_INT4]);
    const [off] = dbMock.dbRead.$queryRaw.mock.calls;
    expect(isTagCall(off)).toBe(true);
    expect(sentStatement(off).text).toContain('FROM "Model"');
    expect(sentStatement(off).values.slice(0, 2)).toEqual([USER, PAST_INT4]);
    expect(kyselyQuery).not.toHaveBeenCalled();

    turnOn();
    dbMock.dbRead.$queryRaw.mockClear();
    await userModelCountSfwCache.fetch([USER_2, PAST_INT4]);
    await userModelCountCache.refresh(USER);
    await userPostCountPublicCache.refresh(USER);
    // The sfw miss, the three model-count refreshes, the replica-only post count.
    // By identity: the two Kysely mocks are structurally equal, so `toEqual` on them cannot tell
    // the pools apart.
    expect(kyselyQuery.mock.calls.map(([pool]) => poolName(pool))).toEqual([
      'replica',
      'primary',
      'primary',
      'primary',
      'replica',
    ]);
    expect(kyselyQuery.mock.calls[0][1].values).not.toContain(PAST_INT4);
    expect(kyselyQuery.mock.calls[0][1].values[0]).toBe(USER_2);
    expect(kyselyQuery.mock.calls[4][1].text).toContain('FROM "Post"');
    expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
  });

  it("user content counts: the image counter keeps its 'Prisma.Sql' call off", async () => {
    await userImageVideoCountCache.fetch([USER]);
    const [off] = dbMock.dbRead.$queryRaw.mock.calls;
    expect(isSql(off[0])).toBe(true);
    expect(off).toHaveLength(1);
    expect((off[0] as unknown as Prisma.Sql).text).toContain('FROM "Image"');
  });

  it.each([
    [
      'cosmeticEntityCaches (frames)',
      () => cosmeticEntityCaches.Image,
      `IS DISTINCT FROM 'string'`,
    ],
    [
      'eventDecorationEntityCaches',
      () => eventDecorationEntityCaches.Image,
      `jsonb_typeof(c.data->'event') = 'string'`,
    ],
  ])('%s: the primary either way, a tag OFF', async (_, cache, marker) => {
    await cache().fetch([IMAGE, PAST_INT4]);
    const offCalls = dbMock.dbWrite.$queryRaw.mock.calls.filter((call) =>
      sentStatement(call).text.includes(marker)
    );
    expect(offCalls).toHaveLength(1);
    expect(isTagCall(offCalls[0])).toBe(true);
    expect(sentStatement(offCalls[0]).text).toContain(
      `uc."equippedToType" = 'Image'::"CosmeticEntity"`
    );
    expect(sentStatement(offCalls[0]).values).toEqual([IMAGE, PAST_INT4]);
    expect(kyselyQuery).not.toHaveBeenCalled();

    turnOn();
    dbMock.dbWrite.$queryRaw.mockClear();
    installFakeCacheRedis();
    await cache().fetch([IMAGE, PAST_INT4]);
    const onCalls = kyselyQuery.mock.calls.filter(([, statement]) =>
      statement.text.includes(marker)
    );
    expect(onCalls).toHaveLength(1);
    expect(onCalls[0][0]).toBe(kyselyWrite);
    expect(onCalls[0][1].values).toEqual([IMAGE]);
    expect(
      dbMock.dbWrite.$queryRaw.mock.calls.filter((call) =>
        sentStatement(call).text.includes(marker)
      )
    ).toHaveLength(0);
  });

  it('getStickerBalances: the replica, a tag OFF; a user past int4 stays on Prisma ON', async () => {
    await getStickerBalances(USER, { newestFirst: true });
    const [off] = dbMock.dbRead.$queryRaw.mock.calls;
    expect(isTagCall(off)).toBe(true);
    expect(sentStatement(off).values).toEqual([USER]);
    expect(sentStatement(off).text).toContain('ORDER BY MAX(uc."obtainedAt") DESC');

    turnOn();
    kyselyQuery.mockResolvedValue([{ cosmeticId: 1, remaining: 3, unlimited: false }]);
    await expect(getStickerBalances(USER_2)).resolves.toEqual([{ cosmeticId: 1, remaining: 3 }]);
    expect(kyselyQuery.mock.calls[0][0]).toBe(kyselyRead);
    expect(kyselyQuery.mock.calls[0][1].values).toEqual([USER_2]);

    await getStickerBalances(PAST_INT4);
    expect(kyselyQuery).toHaveBeenCalledTimes(1);
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(2);
    expect(sentStatement(dbMock.dbRead.$queryRaw.mock.calls[1]).values).toEqual([PAST_INT4]);
  });

  it('getModelPaidAccessGates: every id through Prisma OFF, ON drops the id past int4', async () => {
    await getModelPaidAccessGates([MODEL, PAST_INT4]);
    const [off] = dbMock.dbRead.$queryRaw.mock.calls;
    expect(isTagCall(off)).toBe(true);
    expect(sentStatement(off).values).toEqual([MODEL, PAST_INT4]);

    turnOn();
    kyselyQuery.mockResolvedValue([{ modelId: MODEL, deadline: null, versionIds: [5, 6] }]);
    const on = await getModelPaidAccessGates([MODEL, PAST_INT4]);
    expect(on.get(MODEL)).toEqual({ earlyAccessDeadline: null, gated: true, versionIds: [5, 6] });
    expect(kyselyQuery.mock.calls[0][0]).toBe(kyselyRead);
    expect(kyselyQuery.mock.calls[0][1].values).toEqual([MODEL]);

    kyselyQuery.mockClear();
    await expect(getModelPaidAccessGates([PAST_INT4])).resolves.toEqual(new Map());
    expect(kyselyQuery).not.toHaveBeenCalled();
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('getUserCollectionPermissionsByIds: OFF unchanged, ON reads permissions as text[]', async () => {
    await getUserCollectionPermissionsByIds({ ids: [COLLECTION, PAST_INT4], userId: USER });
    const [off] = dbMock.dbRead.$queryRaw.mock.calls;
    expect(isTagCall(off)).toBe(true);
    const offStatement = sentStatement(off);
    expect(offStatement.text).toContain('cc.permissions as "contributorPermissions"');
    expect(offStatement.values).toEqual([USER, USER, 'Accepted', COLLECTION, PAST_INT4]);

    turnOn();
    await getUserCollectionPermissionsByIds({ ids: [COLLECTION, PAST_INT4], userId: USER });
    expect(kyselyQuery.mock.calls[0][0]).toBe(kyselyRead);
    const on = kyselyQuery.mock.calls[0][1];
    expect(on.text).toContain('cc.permissions::text[] as "contributorPermissions"');
    expect(on.values).toEqual([USER, USER, 'Accepted', COLLECTION]);
    // Only the cast differs from the off statement for the same ids.
    expect(on.text.replace('::text[]', '')).toBe(
      collectionPermissionsStatement({ ids: [COLLECTION], userId: USER }).text
    );

    // A viewer id past int4 stays on Prisma; no viewer goes to Kysely.
    await getUserCollectionPermissionsByIds({ ids: [COLLECTION], userId: PAST_INT4 });
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(2);
    await getUserCollectionPermissionsByIds({ ids: [COLLECTION] });
    expect(kyselyQuery).toHaveBeenCalledTimes(2);
    expect(kyselyQuery.mock.calls[1][1].text).toContain('NULL as "contributorPermissions"');

    // Every collection id past int4: no read at all.
    await expect(
      getUserCollectionPermissionsByIds({ ids: [PAST_INT4], userId: USER })
    ).resolves.toHaveLength(1);
    expect(kyselyQuery).toHaveBeenCalledTimes(2);
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(2);
  });
});
