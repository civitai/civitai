import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as DbLagHelpers from '~/server/db/db-lag-helpers';
import type { SessionUser } from '~/types/session';

vi.setConfig({ hookTimeout: 60_000 });

/**
 * A moderator unpublish records why on the post; the owner's republish has to clear it with the other
 * unpublish stamps, or a later unpublish reads as the moderator's again.
 */

vi.mock('~/server/services/image.service', () => ({ queueImageSearchIndexUpdate: vi.fn() }));
vi.mock('~/server/redis/caches', () => ({
  userPostCountCache: { refresh: vi.fn() },
  userImageVideoCountCaches: { refresh: vi.fn() },
}));
vi.mock('~/server/services/blocklist.service', () => ({
  throwOnBlockedUserContent: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/text-scan/submit', () => ({ scanEntityInBackground: vi.fn() }));
vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbLagHelpers>()),
  preventReplicationLag: vi.fn(async () => undefined),
}));

const { revertRefusedPublish, unpublishPostAsModerator, updatePost } = await import(
  '~/server/services/post.service'
);

const OWNER = 10;
const MOD = 900;
const pg = { db: null as unknown as PGlite };

beforeAll(async () => {
  pg.db = await PGlite.create();
  await pg.db.exec(`
    CREATE TABLE "Post" (
      id int PRIMARY KEY,
      "userId" int NOT NULL,
      "modelVersionId" int,
      "publishedAt" timestamp(3),
      metadata jsonb
    );
    -- The publish refuses a post on a version a moderator took down; this post is on none.
    CREATE TABLE "Model" (id int PRIMARY KEY, status text NOT NULL, "userId" int);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL, status text NOT NULL);
  `);
});

afterAll(async () => {
  await pg.db.close();
});

beforeEach(async () => {
  await pg.db.exec(`TRUNCATE "Post"`);
  const run = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const q = Prisma.sql(strings, ...(values as never[]));
    return pg.db.query(q.text, q.values as unknown[]);
  };
  dbMock.dbWrite.$queryRaw.mockImplementation(
    (async (...a: Parameters<typeof run>) => (await run(...a)).rows) as never
  );
  dbMock.dbWrite.$transaction.mockImplementation((async (fn: (tx: unknown) => unknown) =>
    fn(dbMock.dbWrite)) as never);
  // The Prisma write a publish makes sets no column; it returns the row as it stands.
  dbMock.dbWrite.post.update.mockImplementation(
    (async ({ where }: { where: { id: number } }) =>
      (
        await pg.db.query(
          `SELECT id, "userId", "publishedAt", metadata FROM "Post" WHERE id = $1`,
          [where.id]
        )
      ).rows[0]) as never
  );
  dbMock.dbWrite.image.findMany.mockResolvedValue([]);
});

describe('republishing a post a moderator unpublished', () => {
  it('clears the moderator unpublish reason with the other stamps', async () => {
    await pg.db.query(
      `INSERT INTO "Post" (id, "userId", "publishedAt") VALUES (5, $1, now() - interval '1 day')`,
      [OWNER]
    );
    await unpublishPostAsModerator({ id: 5, userId: MOD, reason: 'csam-text-hold' });
    const before = (
      await pg.db.query<{ metadata: Record<string, unknown> }>(
        `SELECT metadata FROM "Post" WHERE id = 5`
      )
    ).rows[0].metadata;
    expect(before.unpublishedReason).toBe('csam-text-hold');

    await updatePost({
      id: 5,
      user: { id: OWNER, isModerator: false } as SessionUser,
      publishedAt: new Date(),
    });

    const { rows } = await pg.db.query<{
      publishedAt: Date | null;
      metadata: Record<string, unknown>;
    }>(`SELECT "publishedAt", metadata FROM "Post" WHERE id = 5`);
    expect(rows[0].publishedAt).not.toBeNull();
    expect(rows[0].metadata).toEqual({});
  });
});

/**
 * A publish into a collection is written before the collection's entry limit is checked; when the
 * limit refuses it, the controller takes it back with `revertRefusedPublish` (civitai#12175).
 */
describe('a publish its collection entry limit refuses', () => {
  const readPost = async () =>
    (
      await pg.db.query<{ publishedAt: Date | null; metadata: Record<string, unknown> | null }>(
        `SELECT "publishedAt", metadata FROM "Post" WHERE id = 5`
      )
    ).rows[0];
  const publishThenRefuse = async (publishedBefore: Date | null) => {
    const published = await updatePost({
      id: 5,
      user: { id: OWNER, isModerator: false } as SessionUser,
      publishedAt: new Date(),
    });
    expect((await readPost()).publishedAt).not.toBeNull();
    await revertRefusedPublish({
      id: 5,
      publishedAt: publishedBefore,
      stamps: 'clearedUnpublishStamps' in published ? published.clearedUnpublishStamps : {},
    });
  };

  it("keeps a moderator's takedown stamps, through a second refused publish", async () => {
    await pg.db.query(
      `INSERT INTO "Post" (id, "userId", "publishedAt") VALUES (5, $1, now() - interval '1 day')`,
      [OWNER]
    );
    await unpublishPostAsModerator({ id: 5, userId: MOD, reason: 'tos-violation' });
    const takenDown = await readPost();
    expect(takenDown.metadata).toMatchObject({
      unpublishedBy: MOD,
      unpublishedReason: 'tos-violation',
      prevPublishedAt: expect.any(String),
      unpublishedAt: expect.any(String),
    });

    await publishThenRefuse(null);
    expect(await readPost()).toEqual(takenDown);
    await publishThenRefuse(null);
    expect(await readPost()).toEqual(takenDown);
  });

  it('puts an ordinary draft back as a draft, adding nothing', async () => {
    await pg.db.query(`INSERT INTO "Post" (id, "userId") VALUES (5, $1)`, [OWNER]);

    await publishThenRefuse(null);
    expect(await readPost()).toEqual({ publishedAt: null, metadata: null });
  });
});
