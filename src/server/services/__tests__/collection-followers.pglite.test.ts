import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { getCollectionFollowerReader } from '~/server/services/collection-followers.service';

const fixture = vi.hoisted(() => ({ db: null as PGlite | null }));

vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { fakeKyselyDbLazy } = await import('~/test-utils/kysely-raw-fake');
  const execute = async (strings: readonly string[], ...parameters: unknown[]) => {
    const sql = strings.reduce((query, part, i) => query + (i === 0 ? '' : `$${i}`) + part, '');
    return (await fixture.db!.query(sql, parameters)).rows;
  };
  return fakeKyselyDbLazy(execute, execute);
});

beforeAll(async () => {
  fixture.db = new PGlite();
  await fixture.db.exec(`
    CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD');
    CREATE TABLE "Collection" (id int PRIMARY KEY, "userId" int, mode text, read text);
    CREATE TABLE "User" (
      id int PRIMARY KEY, username text, "deletedAt" timestamp, "bannedAt" timestamp, settings jsonb
    );
    CREATE TABLE "CollectionContributor" (
      "collectionId" int, "userId" int, permissions "CollectionContributorPermission"[]
    );
    CREATE TABLE "UserEngagement" ("userId" int, "targetUserId" int, type text);
    INSERT INTO "Collection" VALUES (1, 1, null, 'Public'), (2, 1, null, 'Private');
    INSERT INTO "User" (id, username) SELECT id, 'user-' || id FROM generate_series(1,32) AS id;
    INSERT INTO "CollectionContributor" SELECT 1, id, ARRAY['VIEW']::"CollectionContributorPermission"[]
      FROM generate_series(1,31) AS id;
    INSERT INTO "CollectionContributor" VALUES (1, 32, ARRAY['ADD']::"CollectionContributorPermission"[]);
    UPDATE "User" SET settings = '{"hideFromReactionLists":true}' WHERE id = 31;
    UPDATE "User" SET "bannedAt" = now() WHERE id = 30;
    INSERT INTO "UserEngagement" VALUES (1, 29, 'Block'), (28, 1, 'Block');
  `);
});

afterAll(() => fixture.db?.close());

it('counts follows and pages the visible names, hiding opt-outs and blocks in either direction', async () => {
  const reader = await getCollectionFollowerReader(1, 1);
  expect(await reader.count()).toBe(29);
  const firstPage = await reader.list();
  expect(firstPage.items.map(({ id }) => id)).toEqual(Array.from({ length: 25 }, (_, i) => 27 - i));
  expect(firstPage.nextCursor).toBe(2);
  const lastPage = await reader.list(firstPage.nextCursor);
  expect(lastPage).toEqual({ items: [{ id: 2, username: 'user-2' }], nextCursor: undefined });
});

it('refuses collection access for non-owners and private collections', async () => {
  await expect(getCollectionFollowerReader(1, 2)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(getCollectionFollowerReader(2, 1)).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
