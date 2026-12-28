import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import type * as PrismaSqlKysely from '~/server/db/prisma-sql-kysely';

// The switch, read synchronously. FLIPT_FEATURE_FLAGS stays real, so the key asserted below is the
// one production evaluates. A client exists, so the gate never starts Flipt itself.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFliptSync: vi.fn(),
  getFliptClientSync: vi.fn(() => ({})),
  ensureFliptInitialized: vi.fn(async () => undefined),
}));
// The Kysely executor, stubbed: what it returns against what Prisma returns is pinned against a real
// database in hot-reads-13.kysely-parity.test.ts. `isPgInt4` stays real.
vi.mock('~/server/db/prisma-sql-kysely', async (importOriginal) => ({
  ...(await importOriginal<typeof PrismaSqlKysely>()),
  queryPrismaSql: vi.fn(),
}));

import { dbMock, resetSharedMocks } from '~/__tests__/mocks';
import { queryPrismaSql } from '~/server/db/prisma-sql-kysely';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { isFliptSync } from '~/server/flipt/client';
import { readImageResourceRows } from '~/server/redis/caches';
import { hasEntityAccess } from '~/server/services/common.service';
import { queryContestCollectionItems } from '~/server/services/contest-collection-items.cache';
import { resetHotReads13GateForTests, runHotRead13 } from '~/server/services/hot-reads-13.reads';
import {
  getImage,
  getImagesForModelVersion,
  readImageResourcesForImage,
} from '~/server/services/image.service';

/**
 * The six reads behind `kysely-hot-reads-13`: the flag is evaluated by its key; OFF, each read calls
 * Prisma's `$queryRaw` on the client it always used, in the form it always used (a tag or a
 * `Prisma.Sql`), with every id it was given; ON, the same statement goes to `queryPrismaSql` on the
 * matching Kysely client (the primary for dbWrite), with ids past int4 left out, and Prisma is not
 * called. A missing key or a throwing read is OFF.
 */

const flag = vi.mocked(isFliptSync);
const kyselyQuery = vi.mocked(queryPrismaSql);
const FLAG = 'kysely-hot-reads-13';

// Pairwise distinct.
const IMAGE = 15101;
const IMAGE_2 = 15102;
const VERSION = 15201;
const POST = 15301;
const OWNER = 15401;
const VIEWER = 15402;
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

beforeEach(() => {
  resetSharedMocks();
  resetHotReads13GateForTests();
  flag.mockReset().mockReturnValue(false);
  kyselyQuery.mockReset().mockResolvedValue([]);
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
  dbMock.dbWrite.$queryRaw.mockResolvedValue([] as never);
});

describe('control', () => {
  it('the routing checks below can tell the clients apart', () => {
    expect(kyselyRead).not.toBe(kyselyWrite);
    expect(dbMock.dbRead).not.toBe(dbMock.dbWrite);
  });
});

describe('runHotRead13', () => {
  const statement = Prisma.sql`SELECT ${IMAGE} AS a WHERE ${Prisma.sql`x = ${'y'}`} AND ${Prisma.join(
    [1, 2]
  )}`;

  it("OFF, 'sql': the statement object to the client's $queryRaw", async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ a: 1 }] as never);
    await expect(runHotRead13(dbMock.dbRead as never, statement, false, 'sql')).resolves.toEqual([
      { a: 1 },
    ]);
    expect(dbMock.dbRead.$queryRaw.mock.calls).toEqual([[statement]]);
    expect(kyselyQuery).not.toHaveBeenCalled();
  });

  it("OFF, 'tag': called as a tag, and Prisma builds the same text and values from it", async () => {
    await runHotRead13(dbMock.dbWrite as never, statement, false, 'tag');
    const [call] = dbMock.dbWrite.$queryRaw.mock.calls;
    const strings = call[0] as unknown as TemplateStringsArray;
    expect(Array.isArray(strings.raw)).toBe(true);
    const rebuilt = sentStatement(call);
    expect(rebuilt.text).toBe(statement.text);
    expect(rebuilt.values).toEqual(statement.values);
    expect(rebuilt.text).toBe('SELECT $1 AS a WHERE x = $2 AND $3,$4');
    expect(kyselyQuery).not.toHaveBeenCalled();
  });

  it.each<[string, 'dbRead' | 'dbWrite', () => unknown]>([
    ['the replica', 'dbRead', () => kyselyRead],
    ['the primary', 'dbWrite', () => kyselyWrite],
  ])('ON: the statement to Kysely on the pool matching %s', async (_, client, pool) => {
    kyselyQuery.mockResolvedValue([{ a: 2 }]);
    await expect(runHotRead13(dbMock[client] as never, statement, true, 'tag')).resolves.toEqual([
      { a: 2 },
    ]);
    expect(kyselyQuery.mock.calls).toEqual([[pool(), statement]]);
    expect(kyselyQuery.mock.calls[0][0]).toBe(pool());
    expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
  });
});

describe('the readers', () => {
  it('queryContestCollectionItems: OFF reads every id through Prisma, ON drops the id past int4', async () => {
    await queryContestCollectionItems([IMAGE, PAST_INT4]);
    expect(flag.mock.calls).toEqual([[FLAG]]);
    expect(sentStatement(dbMock.dbRead.$queryRaw.mock.calls[0]).values).toEqual([IMAGE, PAST_INT4]);
    expect(kyselyQuery).not.toHaveBeenCalled();

    resetHotReads13GateForTests();
    dbMock.dbRead.$queryRaw.mockClear();
    flag.mockReturnValue(true);
    await queryContestCollectionItems([IMAGE, PAST_INT4]);
    expect(kyselyQuery).toHaveBeenCalledTimes(1);
    expect(kyselyQuery.mock.calls[0][0]).toBe(kyselyRead);
    expect(kyselyQuery.mock.calls[0][1].values).toEqual([IMAGE]);
    expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();

    kyselyQuery.mockClear();
    await expect(queryContestCollectionItems([PAST_INT4])).resolves.toEqual([]);
    expect(kyselyQuery).not.toHaveBeenCalled();
  });

  it('readImageResourcesForImage (image.getResources): replica either way, no read for an id past int4 when ON', async () => {
    await readImageResourcesForImage(IMAGE);
    expect(sentStatement(dbMock.dbRead.$queryRaw.mock.calls[0]).values).toEqual([IMAGE]);
    expect(kyselyQuery).not.toHaveBeenCalled();

    resetHotReads13GateForTests();
    flag.mockReturnValue(true);
    await readImageResourcesForImage(IMAGE_2);
    expect(kyselyQuery.mock.calls[0][0]).toBe(kyselyRead);
    expect(kyselyQuery.mock.calls[0][1].values).toEqual([IMAGE_2]);
    await expect(readImageResourcesForImage(PAST_INT4)).resolves.toEqual([]);
    expect(kyselyQuery).toHaveBeenCalledTimes(1);
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it.each<[string, 'dbRead' | 'dbWrite', () => unknown]>([
    ['the replica', 'dbRead', () => kyselyRead],
    ['the primary', 'dbWrite', () => kyselyWrite],
  ])('readImageResourceRows (imageResourcesCache) on %s', async (_, client, pool) => {
    await readImageResourceRows(dbMock[client] as never, [IMAGE, PAST_INT4]);
    expect(isSql(dbMock[client].$queryRaw.mock.calls[0][0])).toBe(true);
    expect(sentStatement(dbMock[client].$queryRaw.mock.calls[0]).values).toEqual([
      IMAGE,
      PAST_INT4,
    ]);

    resetHotReads13GateForTests();
    flag.mockReturnValue(true);
    await readImageResourceRows(dbMock[client] as never, [IMAGE, PAST_INT4]);
    expect(kyselyQuery.mock.calls[0][0]).toBe(pool());
    expect(kyselyQuery.mock.calls[0][1].values).toEqual([IMAGE]);
    expect(dbMock[client].$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('getImagesForModelVersion: the db override picks the pool, and only ON casts the version array', async () => {
    await getImagesForModelVersion({
      modelVersionIds: [VERSION, PAST_INT4],
      db: dbMock.dbWrite as never,
    });
    const off = dbMock.dbWrite.$queryRaw.mock.calls[0][0] as unknown as Prisma.Sql;
    expect(isSql(off)).toBe(true);
    expect(off.text).toContain('unnest(ARRAY[$1,$2]) AS full_mv(id)');
    expect(off.values.slice(0, 2)).toEqual([VERSION, PAST_INT4]);

    resetHotReads13GateForTests();
    flag.mockReturnValue(true);
    await getImagesForModelVersion({
      modelVersionIds: [VERSION, PAST_INT4],
      db: dbMock.dbWrite as never,
    });
    expect(kyselyQuery.mock.calls[0][0]).toBe(kyselyWrite);
    const on = kyselyQuery.mock.calls[0][1];
    expect(on.text).toContain('unnest(ARRAY[$1]::int[]) AS full_mv(id)');
    expect(on.values[0]).toBe(VERSION);
    expect(on.values).not.toContain(PAST_INT4);
    expect(dbMock.dbWrite.$queryRaw).toHaveBeenCalledTimes(1);

    kyselyQuery.mockClear();
    await expect(getImagesForModelVersion({ modelVersionIds: [PAST_INT4] })).resolves.toEqual([]);
    expect(kyselyQuery).not.toHaveBeenCalled();
  });

  it('hasEntityAccess: the availability read on the replica, the access read on the primary', async () => {
    const availability = [{ entityId: POST, userId: OWNER, availability: 'Private' }];
    const access = [{ entityId: POST, hasAccess: true, permissions: 1 }];
    const expected = [
      {
        entityId: POST,
        entityType: 'Post',
        hasAccess: true,
        permissions: 1,
        availability: 'Private',
      },
      {
        entityId: PAST_INT4,
        entityType: 'Post',
        hasAccess: false,
        permissions: -1,
        availability: 'Private',
      },
    ];

    dbMock.dbRead.$queryRaw.mockResolvedValue(availability as never);
    dbMock.dbWrite.$queryRaw.mockResolvedValue(access as never);
    const off = await hasEntityAccess({
      entityType: 'Post',
      entityIds: [POST, PAST_INT4],
      userId: VIEWER,
    });
    expect(isSql(dbMock.dbRead.$queryRaw.mock.calls[0][0])).toBe(true);
    expect(sentStatement(dbMock.dbRead.$queryRaw.mock.calls[0]).values).toEqual([POST, PAST_INT4]);
    expect(sentStatement(dbMock.dbWrite.$queryRaw.mock.calls[0]).values).toEqual([
      POST,
      PAST_INT4,
      'Post',
      VIEWER,
    ]);
    expect(kyselyQuery).not.toHaveBeenCalled();

    resetHotReads13GateForTests();
    dbMock.dbRead.$queryRaw.mockClear();
    dbMock.dbWrite.$queryRaw.mockClear();
    flag.mockReturnValue(true);
    kyselyQuery.mockResolvedValueOnce(availability).mockResolvedValueOnce(access);
    const on = await hasEntityAccess({
      entityType: 'Post',
      entityIds: [POST, PAST_INT4],
      userId: VIEWER,
    });
    expect(kyselyQuery.mock.calls.map(([pool]) => pool)).toEqual([kyselyRead, kyselyWrite]);
    expect(kyselyQuery.mock.calls[0][0]).toBe(kyselyRead);
    expect(kyselyQuery.mock.calls[1][0]).toBe(kyselyWrite);
    expect(kyselyQuery.mock.calls[0][1].values).toEqual([POST]);
    expect(kyselyQuery.mock.calls[1][1].values).toEqual([POST, 'Post', VIEWER]);
    expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
    expect(on).toEqual(off);
    expect(on).toEqual(expected);
  });

  it('getImage: an id past int4 is NOT_FOUND without a read when ON, a Prisma read when OFF', async () => {
    await expect(getImage({ id: PAST_INT4 })).rejects.toThrow(/No image with id/);
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(1);
    expect(sentStatement(dbMock.dbRead.$queryRaw.mock.calls[0]).values).toContain(PAST_INT4);

    resetHotReads13GateForTests();
    flag.mockReturnValue(true);
    await expect(getImage({ id: PAST_INT4 })).rejects.toThrow(/No image with id/);
    expect(kyselyQuery).not.toHaveBeenCalled();

    await expect(getImage({ id: IMAGE })).rejects.toThrow(/No image with id/);
    expect(kyselyQuery.mock.calls[0][0]).toBe(kyselyRead);
    expect(kyselyQuery.mock.calls[0][1].values).toContain(IMAGE);
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(1);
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
    await queryContestCollectionItems([IMAGE]);
    expect(flag).toHaveBeenCalledTimes(1);
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(1);
    expect(kyselyQuery).not.toHaveBeenCalled();
  });
});
