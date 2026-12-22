import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import {
  userCollectionCountCache,
  userCollectionCountPublicCache,
  userCollectionCountSfwCache,
} from '~/server/redis/caches';
import { COLLECTION_SEARCH_ELIGIBLE } from '~/server/search-index/collection-search-eligibility';

/** Playlists (`CollectionType.Music`) are listed and counted like any other public collection. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const OWNER = 52;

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

  it('index a public playlist', async () => {
    const query = Prisma.sql`SELECT c.id FROM "Collection" c WHERE ${Prisma.join(
      COLLECTION_SEARCH_ELIGIBLE,
      ' AND '
    )} ORDER BY c.id`;
    const { rows } = await db.query<{ id: number }>(query.text, query.values);
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3]);
  });

  it("count a playlist but no folder in a profile's public collections", async () => {
    installFakeCacheRedis();
    const [all, sfw, pub] = await Promise.all([
      userCollectionCountCache.fetch([OWNER]),
      userCollectionCountSfwCache.fetch([OWNER]),
      userCollectionCountPublicCache.fetch([OWNER]),
    ]);
    expect(all[OWNER].collectionCount).toBe(3);
    expect(sfw[OWNER].collectionCount).toBe(3);
    expect(pub[OWNER].collectionCount).toBe(3);
  });

  it('refresh every count variant when a collection goes away', async () => {
    installFakeCacheRedis();
    await db.exec(`INSERT INTO "Collection" (id, "userId", read) VALUES (5, ${OWNER}, 'Public')`);
    await userCollectionCountCache.refresh(OWNER);
    for (const cache of [userCollectionCountSfwCache, userCollectionCountPublicCache])
      expect((await cache.fetch([OWNER]))[OWNER].collectionCount).toBe(4);
    await db.exec(`DELETE FROM "Collection" WHERE id = 5`);
    await userCollectionCountCache.refresh(OWNER);
    for (const cache of [
      userCollectionCountCache,
      userCollectionCountSfwCache,
      userCollectionCountPublicCache,
    ])
      expect((await cache.fetch([OWNER]))[OWNER].collectionCount).toBe(3);
  });
});
