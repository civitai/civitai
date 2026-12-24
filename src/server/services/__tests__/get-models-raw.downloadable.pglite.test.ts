import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getModelsRaw } from '~/server/services/model.service';
import { redisMock } from '~/__tests__/mocks/redis.mock';

/**
 * Download Available keeps a model when one of the Published versions the feed shows lets users
 * download it (usageControl Download). Download Disabled, moderators only, keeps one when none of those
 * versions does. The feed query is captured as built and run against PGlite.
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

const DOWNLOAD = 1; // one downloadable version; its generation-only ones are a Draft and a Private
const GENERATION_ONLY = 2; // every version is generation-only
const INTERNAL_ONLY = 3; // on-site generation only
const MIXED = 4; // a generation-only version beside a downloadable one
const DRAFT_DOWNLOAD = 5; // its downloadable version is a Draft
const PRIVATE_DOWNLOAD = 6; // its downloadable version is Private; its Public one is generation-only
const EXTERNAL_ONLY = 7; // external (API) generation only
const PRIVATE_ONLY = 8; // its one Published version is Private and generation-only

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ModelModifier" AS ENUM ('Archived', 'TakenDown');
    CREATE TYPE "ModelStatus" AS ENUM ('Draft', 'Published');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Private');
    CREATE TYPE "ModelUsageControl" AS ENUM
      ('Download', 'Generation', 'InternalGeneration', 'ExternalGeneration');
    CREATE TABLE "Model" (
      id int PRIMARY KEY, "userId" int DEFAULT 1, "nsfwLevel" int DEFAULT 0, name text, "sfwName" text, "coverImageId" int, "sfwCoverImageId" int,
      type text, "sfwOnly" bool DEFAULT false, nsfw bool DEFAULT false,
      "createdAt" timestamp DEFAULT now(), "publishedAt" timestamp DEFAULT now(),
      locked bool DEFAULT false, meta jsonb
    );
    CREATE TABLE "ModelMetric" (
      "modelId" int PRIMARY KEY, "userId" int DEFAULT 1, "lastVersionAt" timestamp DEFAULT now(),
      status "ModelStatus" DEFAULT 'Published', availability "Availability" DEFAULT 'Public',
      mode "ModelModifier", "nsfwLevel" int DEFAULT 1, minor bool DEFAULT false,
      poi bool DEFAULT false, "downloadCount" int DEFAULT 0, "thumbsUpCount" int DEFAULT 0,
      "thumbsDownCount" int DEFAULT 0, "commentCount" int DEFAULT 0,
      "collectedCount" int DEFAULT 0, "tippedAmountCount" int DEFAULT 0
    );
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "modelId" int, status "ModelStatus",
      availability "Availability" NOT NULL DEFAULT 'Public',
      "usageControl" "ModelUsageControl" NOT NULL DEFAULT 'Download'
    );
    CREATE TABLE "TagsOnModels" ("modelId" int, "tagId" int);
    INSERT INTO "Model" (id, name) SELECT i, 'm' || i FROM generate_series(1, 8) i;
    INSERT INTO "ModelMetric" ("modelId") SELECT i FROM generate_series(1, 8) i;
    INSERT INTO "ModelVersion" (id, "modelId", status, availability, "usageControl") VALUES
      (10, ${DOWNLOAD}, 'Published', 'Public', 'Download'),
      (11, ${DOWNLOAD}, 'Draft', 'Public', 'Generation'),
      (12, ${DOWNLOAD}, 'Published', 'Private', 'Generation'),
      (20, ${GENERATION_ONLY}, 'Published', 'Public', 'Generation'),
      (30, ${INTERNAL_ONLY}, 'Published', 'Public', 'InternalGeneration'),
      (40, ${MIXED}, 'Published', 'Public', 'Generation'),
      (41, ${MIXED}, 'Published', 'Public', 'Download'),
      (50, ${DRAFT_DOWNLOAD}, 'Draft', 'Public', 'Download'),
      (51, ${DRAFT_DOWNLOAD}, 'Published', 'Public', 'Generation'),
      (60, ${PRIVATE_DOWNLOAD}, 'Published', 'Private', 'Download'),
      (61, ${PRIVATE_DOWNLOAD}, 'Published', 'Public', 'Generation'),
      (70, ${EXTERNAL_ONLY}, 'Published', 'Public', 'ExternalGeneration'),
      (80, ${PRIVATE_ONLY}, 'Published', 'Private', 'Generation');
  `);
});
afterAll(() => db.close());
beforeEach(() => {
  capturedQueries.length = 0;
});

const moderator = { id: 99, isModerator: true };

async function feedIds(
  input: Record<string, unknown>,
  publicVersionsOnly?: boolean,
  user?: { id: number; isModerator: boolean }
) {
  await getModelsRaw({
    input: { browsingLevel: 1, take: 20, sort: 'Newest', period: 'AllTime', ...input } as never,
    publicVersionsOnly,
    user,
  });
  const q = capturedQueries[0];
  const { rows } = await db.query<{ id: number }>(q.text, q.values as never[]);
  return rows.map((r) => r.id).sort((a, b) => a - b);
}

describe('getModelsRaw with downloadable', () => {
  it('keeps models with a Published downloadable version only', async () => {
    expect(await feedIds({ downloadable: true })).toEqual([DOWNLOAD, MIXED]);
  });

  // Signed out the feed shows Public versions only; a feed pinned to ids shows Private ones too.
  it('counts a Private downloadable version only where the feed shows Private versions', async () => {
    expect(await feedIds({ downloadable: true, ids: [PRIVATE_DOWNLOAD] })).toEqual([
      PRIVATE_DOWNLOAD,
    ]);
    capturedQueries.length = 0;
    expect(await feedIds({ downloadable: true, ids: [PRIVATE_DOWNLOAD] }, true)).toEqual([]);
  });

  it('applies no filter when unset', async () => {
    expect(await feedIds({})).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe('getModelsRaw with downloadDisabled (civitai#12969)', () => {
  it('keeps, for a moderator, models with no Published downloadable version', async () => {
    expect(await feedIds({ downloadDisabled: true }, undefined, moderator)).toEqual([
      GENERATION_ONLY,
      INTERNAL_ONLY,
      DRAFT_DOWNLOAD,
      PRIVATE_DOWNLOAD,
      EXTERNAL_ONLY,
    ]);
  });

  it('drops a model with no version the feed shows', async () => {
    const input = { downloadDisabled: true, ids: [PRIVATE_ONLY] };
    expect(await feedIds(input, undefined, moderator)).toEqual([PRIVATE_ONLY]);
    capturedQueries.length = 0;
    expect(await feedIds(input, true, moderator)).toEqual([]);
  });

  it('counts a Private downloadable version only where the feed shows Private versions', async () => {
    const input = { downloadDisabled: true, ids: [PRIVATE_DOWNLOAD] };
    expect(await feedIds(input, undefined, moderator)).toEqual([]);
    capturedQueries.length = 0;
    expect(await feedIds(input, true, moderator)).toEqual([PRIVATE_DOWNLOAD]);
  });

  it.each([
    ['signed out', undefined],
    ['signed in, not a moderator', { id: 98, isModerator: false }],
  ])('does nothing for a viewer %s', async (_, user) => {
    expect(await feedIds({ downloadDisabled: true }, undefined, user)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
  });
});
