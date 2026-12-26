import { PGlite } from '@electric-sql/pglite';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { getCollectionFollowerReader } from '~/server/services/collection-followers.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';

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

it('exports the owner’s count and visible followers only with the dedicated OAuth grant', async () => {
  installFakeCacheRedis();
  const { default: handler } = await import('~/pages/api/v1/creator/collections/[id]/followers');
  const grant = TokenScope.CreatorCollectionFollowersRead;
  const call = async ({
    userId = 1,
    tokenScope = grant,
    subject = { type: 'oauth', id: 'fixture' },
    query = { id: '1' },
  }: {
    userId?: number | null;
    tokenScope?: bigint;
    subject?: { type: 'oauth' | 'apiKey'; id: string } | null;
    query?: Record<string, string>;
  } = {}) => {
    const headers = new Map<string, unknown>();
    const result = { status: 200, body: undefined as unknown, headers };
    const res = {
      status(code: number) {
        result.status = code;
        return res;
      },
      json(body: unknown) {
        result.body = body;
        return res;
      },
      setHeader: (name: string, value: unknown) => headers.set(name, value),
      getHeader: (name: string) => headers.get(name),
      on: () => res,
      once: () => res,
      end: () => res,
    };
    await handler(
      {
        method: 'GET',
        query,
        headers: {},
        cookies: {},
        url: `/api/v1/creator/collections/${query.id}/followers`,
        context: {
          session: userId === null ? null : { user: { id: userId, username: 'fixture' } },
          tokenScope,
          subject,
        },
      } as unknown as NextApiRequest,
      res as unknown as NextApiResponse
    );
    return result;
  };

  expect((await call({ userId: null })).status).toBe(401);
  expect((await call({ subject: null })).status).toBe(403);
  expect((await call({ tokenScope: TokenScope.CollectionsRead })).status).toBe(403);
  expect((await call({ subject: { type: 'apiKey', id: 'fixture' } })).status).toBe(403);
  expect((await call({ userId: 2 })).status).toBe(404);
  expect((await call({ query: { id: '2' } })).status).toBe(404);
  expect((await call({ query: { id: '1', cursor: '2147483648' } })).status).toBe(400);

  const first = await call();
  expect(first.status).toBe(200);
  expect(first.headers.get('Cache-Control')).toBe('private, no-store');
  expect(first.body).toEqual({
    followerCount: 29,
    items: Array.from({ length: 25 }, (_, i) => ({ id: 27 - i, username: `user-${27 - i}` })),
    nextCursor: 2,
  });
  const cursor = (first.body as { nextCursor: number }).nextCursor;
  const last = await call({ query: { id: '1', cursor: String(cursor) } });
  expect(last.status).toBe(200);
  expect(last.body).toEqual({
    followerCount: 29,
    items: [{ id: 2, username: 'user-2' }],
    nextCursor: null,
  });
});
