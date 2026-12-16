import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import type * as FliptClient from '~/server/flipt/client';
import {
  userCollectionCountCache,
  userCollectionCountPublicCache,
  userCollectionCountSfwCache,
} from '~/server/redis/caches';
import { COLLECTION_SEARCH_ELIGIBLE } from '~/server/search-index/collection-search-eligibility';
import { getAllCollections } from '~/server/services/collection.service';
import type { SessionUser } from '~/types/session';

/**
 * Playlists (`CollectionType.Music`) are songs' lists: until music is public, only their owner and
 * viewers who can see songs find them. A public playlist stays out of every shared listing.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { FAN, OWNER, STRANGER } = vi.hoisted(() => ({ FAN: 51, OWNER: 52, STRANGER: 53 }));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: async () => undefined,
  isFliptSync: (key: string, entityId?: string) =>
    key === 'music' ? entityId === String(FAN) : null,
}));

const as = (id: number, isModerator = false) => ({ id, isModerator } as SessionUser);

describe('collection listings (collection.getInfinite, /api/v1/collections)', () => {
  beforeEach(() => {
    dbMock.dbRead.collection.findMany.mockResolvedValue([] as never);
  });
  const HIDDEN = [{ OR: [{ type: null }, { type: { not: 'Music' } }] }];
  const lastWhere = () => dbMock.dbRead.collection.findMany.mock.calls.at(-1)?.[0]?.where;
  const typeFilter = async (user: SessionUser | undefined, userId?: number) => {
    await getAllCollections({ input: { limit: 10, userId } as never, user, select: { id: true } });
    return lastWhere()?.AND;
  };

  it('leave playlists out for a viewer without the music flag, signed in or out', async () => {
    expect(await typeFilter(undefined)).toEqual(HIDDEN);
    expect(await typeFilter(as(STRANGER))).toEqual(HIDDEN);
    expect(await typeFilter(as(STRANGER), OWNER)).toEqual(HIDDEN);
  });

  it('keep them for a flagged viewer, a moderator, and the owner listing their own', async () => {
    expect(await typeFilter(as(FAN))).toBeUndefined();
    expect(await typeFilter(as(STRANGER, true))).toBeUndefined();
    expect(await typeFilter(as(OWNER), OWNER)).toBeUndefined();
  });

  it('keep a requested type filter, playlists still left out', async () => {
    await getAllCollections({
      input: { limit: 10, types: ['Image', 'Music'] } as never,
      user: as(STRANGER),
      select: { id: true },
    });
    expect(lastWhere()).toMatchObject({ type: { in: ['Image', 'Music'] }, AND: HIDDEN });
  });
});

describe('the collections search index and profile counts', () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE TYPE "CollectionType" AS ENUM ('Model', 'Article', 'Post', 'Image', 'Music');
      CREATE TYPE "CollectionReadConfiguration" AS ENUM ('Private', 'Public', 'Unlisted');
      CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
      CREATE TYPE "CollectionMode" AS ENUM ('Contest', 'Bookmark', 'Folder');
      CREATE TABLE "Collection" (
        id int PRIMARY KEY, "userId" int, type "CollectionType", read "CollectionReadConfiguration",
        availability "Availability" DEFAULT 'Public', "nsfwLevel" int DEFAULT 1,
        mode "CollectionMode"
      );
      CREATE TABLE "CollectionItem" (id serial PRIMARY KEY, "collectionId" int);
      INSERT INTO "Collection" (id, "userId", type, read) VALUES
        (1, ${OWNER}, 'Image', 'Public'), (2, ${OWNER}, 'Music', 'Public'), (3, ${OWNER}, NULL, 'Public');
      INSERT INTO "Collection" (id, "userId", read, availability, mode)
        VALUES (4, ${OWNER}, 'Public', 'Unsearchable', 'Folder');
      INSERT INTO "CollectionItem" ("collectionId") VALUES (1), (2), (3);
    `);
    const { queryRaw } = pgliteRaw(db);
    dbMock.dbRead.$queryRaw.mockImplementation(queryRaw as never);
    dbMock.dbWrite.$queryRaw.mockImplementation(queryRaw as never);
  });
  afterAll(async () => {
    await db.close();
  });

  it('index no playlist', async () => {
    const query = Prisma.sql`SELECT c.id FROM "Collection" c WHERE ${Prisma.join(
      COLLECTION_SEARCH_ELIGIBLE,
      ' AND '
    )} ORDER BY c.id`;
    const { rows } = await db.query<{ id: number }>(query.text, query.values);
    expect(rows.map((r) => r.id)).toEqual([1, 3]);
  });

  it("count no playlist or folder in a profile's public collections", async () => {
    installFakeCacheRedis();
    const [all, sfw, pub] = await Promise.all([
      userCollectionCountCache.fetch([OWNER]),
      userCollectionCountSfwCache.fetch([OWNER]),
      userCollectionCountPublicCache.fetch([OWNER]),
    ]);
    expect(all[OWNER].collectionCount).toBe(2);
    expect(sfw[OWNER].collectionCount).toBe(2);
    expect(pub[OWNER].collectionCount).toBe(2);
  });

  it('refresh every count variant when a collection goes away', async () => {
    installFakeCacheRedis();
    await db.exec(`INSERT INTO "Collection" (id, "userId", read) VALUES (5, ${OWNER}, 'Public')`);
    await userCollectionCountCache.refresh(OWNER);
    for (const cache of [userCollectionCountSfwCache, userCollectionCountPublicCache])
      expect((await cache.fetch([OWNER]))[OWNER].collectionCount).toBe(3);
    await db.exec(`DELETE FROM "Collection" WHERE id = 5`);
    await userCollectionCountCache.refresh(OWNER);
    for (const cache of [
      userCollectionCountCache,
      userCollectionCountSfwCache,
      userCollectionCountPublicCache,
    ])
      expect((await cache.fetch([OWNER]))[OWNER].collectionCount).toBe(2);
  });
});
