import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getModelsRaw } from '~/server/services/model.service';
import { getAllModelsSchema } from '~/server/schema/model.schema';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

/**
 * Several tags in the models feed are ANDed: a model must carry every one. The feed query is
 * captured from getModelsRaw and run, as built, against PGlite.
 */

redisMock.redis.packed.get.mockImplementation(async () => null);
redisMock.redis.packed.set.mockImplementation(async () => undefined);

const { capturedQueries } = vi.hoisted(() => ({
  capturedQueries: [] as { text: string; values: unknown[] }[],
}));

vi.mock('~/server/db/pgDb', () => ({
  pgDbRead: {
    cancellableQuery: vi.fn(async (query: { text: string; values: unknown[] }) => {
      capturedQueries.push(query);
      return { result: async () => [], cancel: async () => undefined };
    }),
  },
  pgDbWrite: {},
  pgDbReadLong: {},
}));
vi.mock('~/server/flipt/client', () => ({ isFlipt: vi.fn().mockResolvedValue(false) }));

const TAGS = { anime: 10, style: 11 } as const;
const ANIME = 1;
const STYLE = 2;
const BOTH = 3;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ModelModifier" AS ENUM ('Archived', 'TakenDown');
    CREATE TYPE "ModelStatus" AS ENUM ('Draft', 'Published');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Private');
    CREATE TABLE "Model" (
      id int PRIMARY KEY, name text, "sfwName" text, "coverImageId" int, "sfwCoverImageId" int,
      type text, "sfwOnly" bool DEFAULT false, nsfw bool DEFAULT false,
      "createdAt" timestamp DEFAULT now(), "publishedAt" timestamp DEFAULT now(),
      locked bool DEFAULT false, meta jsonb
    );
    CREATE TABLE "ModelMetric" (
      "modelId" int PRIMARY KEY, "userId" int DEFAULT 1, "lastVersionAt" timestamp,
      status "ModelStatus" DEFAULT 'Published', availability "Availability" DEFAULT 'Public',
      mode "ModelModifier", "nsfwLevel" int DEFAULT 1, minor bool DEFAULT false,
      poi bool DEFAULT false, "downloadCount" int DEFAULT 0, "thumbsUpCount" int DEFAULT 0,
      "thumbsDownCount" int DEFAULT 0, "commentCount" int DEFAULT 0,
      "collectedCount" int DEFAULT 0, "tippedAmountCount" int DEFAULT 0
    );
    CREATE TABLE "TagsOnModels" ("modelId" int, "tagId" int, PRIMARY KEY ("modelId", "tagId"));
    INSERT INTO "Model" (id, name) VALUES (1, 'a'), (2, 'b'), (3, 'c');
    INSERT INTO "ModelMetric" ("modelId", "lastVersionAt") VALUES
      (1, '2026-01-03'), (2, '2026-01-02'), (3, '2026-01-01');
    INSERT INTO "TagsOnModels" VALUES (1, 10), (2, 11), (3, 10), (3, 11);
  `);
});
afterAll(() => db.close());
beforeEach(() => {
  capturedQueries.length = 0;
  // The feed's tag lookup by name; the blocked-tag list read (no name filter) finds none.
  dbMock.dbRead.tag.findMany.mockImplementation((async (args: {
    where?: { name?: { in?: string[] } };
  }) =>
    (args.where?.name?.in ?? [])
      .filter((name): name is keyof typeof TAGS => name in TAGS)
      .map((name) => ({ id: TAGS[name] }))) as never);
});

async function feed(tag: string | string[]) {
  const { cursor: _c, ...parsed } = getAllModelsSchema.parse({
    browsingLevel: 1,
    sort: 'Newest',
    tag,
  });
  const result = await getModelsRaw({ input: { ...parsed, take: 10 } as never });
  const q = capturedQueries[0];
  if (!q) return { result, ids: [] as number[] };
  const { rows } = await db.query<{ id: number }>(q.text, q.values as never[]);
  return { result, ids: rows.map((r) => r.id) };
}

describe('the models feed filtered by tags', () => {
  it('keeps the models carrying one tag', async () => {
    expect((await feed('anime')).ids).toEqual([ANIME, BOTH]);
  });

  it('keeps only the models carrying every tag', async () => {
    expect((await feed(['anime', 'style'])).ids).toEqual([BOTH]);
  });

  it('answers empty when one of several names is no tag, without querying', async () => {
    await feed(['anime', 'missing']);
    // The fake query always answers [], so only the absence of a query proves the early return.
    expect(capturedQueries).toHaveLength(0);
  });

  it('adds no filter for one name that is no tag, as before', async () => {
    expect((await feed('missing')).ids).toEqual([ANIME, STYLE, BOTH]);
  });
});
