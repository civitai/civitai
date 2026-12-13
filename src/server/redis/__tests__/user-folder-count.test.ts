import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import type * as FliptClient from '~/server/flipt/client';
import {
  userCollectionCountCache,
  userCollectionCountPublicCache,
  userCollectionCountSfwCache,
  userFolderCountCache,
} from '~/server/redis/caches';

/**
 * Folders are collections, but the profile's Collections tab lists none of them (#10127). So the
 * Collections count leaves them out and the Folders tab gets its own count: the folders a visitor
 * sees there (Public, not hidden in a row; getProfileFolders). Pins the tester-feedback decision
 * to split the two counts (Discord #civitai-testers, HQ task fxwqmo3nr7ca).
 */

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async () => false,
}));

const OWNER = 61;
const NO_PROFILE = 62;

describe('profile Collections and Folders counts', () => {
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
        availability "Availability" DEFAULT 'Public', "nsfwLevel" int DEFAULT 1, mode "CollectionMode"
      );
      CREATE TABLE "UserProfile" ("userId" int PRIMARY KEY, "folderRows" jsonb);
      INSERT INTO "Collection" (id, "userId", type, read, availability, mode) VALUES
        (1, ${OWNER}, 'Image', 'Public', 'Public', NULL),
        (2, ${OWNER}, 'Model', 'Public', 'Public', 'Bookmark'),
        (10, ${OWNER}, NULL, 'Public', 'Unsearchable', 'Folder'),
        (11, ${OWNER}, NULL, 'Public', 'Unsearchable', 'Folder'),
        (12, ${OWNER}, NULL, 'Public', 'Unsearchable', 'Folder'),
        (13, ${OWNER}, NULL, 'Unlisted', 'Unsearchable', 'Folder'),
        (14, ${OWNER}, NULL, 'Private', 'Unsearchable', 'Folder'),
        (20, ${NO_PROFILE}, NULL, 'Public', 'Unsearchable', 'Folder');
      INSERT INTO "UserProfile" ("userId", "folderRows") VALUES (${OWNER}, '[
        {"id": "a", "name": "Shown", "folders": [{"id": 10}, {"id": 11, "hidden": false}]},
        {"id": "b", "name": "Hidden", "folders": [{"id": 12, "hidden": true}]}
      ]');
    `);
    const { queryRaw } = pgliteRaw(db);
    dbMock.dbRead.$queryRaw.mockImplementation(queryRaw as never);
    dbMock.dbWrite.$queryRaw.mockImplementation(queryRaw as never);
  });
  beforeEach(() => {
    installFakeCacheRedis();
  });
  afterAll(async () => {
    await db.close();
  });

  it.each([
    ['all', userCollectionCountCache],
    ['sfw', userCollectionCountSfwCache],
    ['public', userCollectionCountPublicCache],
  ])('%s: the Collections count leaves folders out', async (_, cache) => {
    const counts = await cache.fetch([OWNER, NO_PROFILE]);
    expect(counts[OWNER]?.collectionCount).toBe(2);
    expect(counts[NO_PROFILE]).toBeUndefined();
  });

  it('the Folders count takes the Public folders not hidden in a row', async () => {
    const counts = await userFolderCountCache.fetch([OWNER, NO_PROFILE]);
    expect(counts[OWNER]?.folderCount).toBe(2);
    // A user who never saved folder rows has nothing hidden.
    expect(counts[NO_PROFILE]?.folderCount).toBe(1);
  });
});
