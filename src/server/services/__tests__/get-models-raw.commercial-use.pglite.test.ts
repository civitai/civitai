import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { nonCommercialBaseModels } from '~/server/common/constants';
import { getModelsRaw } from '~/server/services/model.service';
import { redisMock } from '~/__tests__/mocks/redis.mock';

/**
 * The commercial-use filter reads the use a model's card shows (getEffectiveCommercialUse): when its
 * latest published version is on a non-commercial base, the model allows [None] whatever it stores.
 * The feed query is captured as built and run against PGlite.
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

const NON_COMMERCIAL = nonCommercialBaseModels[0];
const COMMERCIAL = 1; // stores {Image}, on SDXL
const NC_LATEST = 2; // stores {Image}; its latest version is on a non-commercial base
const NC_OLDER = 3; // stores {Image}; only an older version is on a non-commercial base
const NONE = 4; // stores {None}, on SDXL; merges off with "different permissions on merges" still on
const NC_DRAFT = 5; // stores {Image}; the non-commercial version is an unpublished Draft
const NC_PRIVATE = 6; // stores {Image}; its latest version, Private, is on a non-commercial base

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ModelModifier" AS ENUM ('Archived', 'TakenDown');
    CREATE TYPE "ModelStatus" AS ENUM ('Draft', 'Published');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Private');
    CREATE TYPE "CommercialUse" AS ENUM ('None', 'Image', 'RentCivit', 'Rent', 'Sell', 'SellMerge');
    CREATE TABLE "Model" (
      id int PRIMARY KEY, "nsfwLevel" int DEFAULT 0, name text, "sfwName" text, "coverImageId" int, "sfwCoverImageId" int,
      type text, "sfwOnly" bool DEFAULT false, nsfw bool DEFAULT false,
      "createdAt" timestamp DEFAULT now(), "publishedAt" timestamp DEFAULT now(),
      locked bool DEFAULT false, meta jsonb, "allowCommercialUse" "CommercialUse"[],
      "allowDerivatives" bool DEFAULT true, "allowDifferentLicense" bool DEFAULT true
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
      id int PRIMARY KEY, "modelId" int, status "ModelStatus", index int, "baseModel" text,
      availability "Availability" NOT NULL DEFAULT 'Public'
    );
    CREATE TABLE "TagsOnModels" ("modelId" int, "tagId" int);
    INSERT INTO "Model" (id, name, "allowCommercialUse") VALUES
      (${COMMERCIAL}, 'a', '{Image}'), (${NC_LATEST}, 'b', '{Image}'), (${NC_OLDER}, 'c', '{Image}'),
      (${NONE}, 'd', '{None}'), (${NC_DRAFT}, 'e', '{Image}'), (${NC_PRIVATE}, 'f', '{Image}');
    UPDATE "Model" SET "allowDerivatives" = false WHERE id = ${NONE};
    INSERT INTO "ModelMetric" ("modelId") SELECT id FROM "Model";
    INSERT INTO "ModelVersion" (id, "modelId", status, index, "baseModel") VALUES
      (10, ${COMMERCIAL}, 'Published', 0, 'SDXL 1.0'),
      (20, ${NC_LATEST}, 'Published', 0, '${NON_COMMERCIAL}'),
      (21, ${NC_LATEST}, 'Published', 1, 'SDXL 1.0'),
      (30, ${NC_OLDER}, 'Published', 0, 'SDXL 1.0'),
      (31, ${NC_OLDER}, 'Published', 1, '${NON_COMMERCIAL}'),
      (40, ${NONE}, 'Published', 0, 'SDXL 1.0'),
      (50, ${NC_DRAFT}, 'Draft', 0, '${NON_COMMERCIAL}'),
      (51, ${NC_DRAFT}, 'Published', 1, 'SDXL 1.0');
    INSERT INTO "ModelVersion" (id, "modelId", status, index, "baseModel", availability) VALUES
      (60, ${NC_PRIVATE}, 'Published', 0, '${NON_COMMERCIAL}', 'Private'),
      (61, ${NC_PRIVATE}, 'Published', 1, 'SDXL 1.0', 'Public');
  `);
});
afterAll(() => db.close());
beforeEach(() => {
  capturedQueries.length = 0;
});

async function feedIds(input: Record<string, unknown>) {
  await getModelsRaw({
    input: { browsingLevel: 1, take: 20, sort: 'Newest', period: 'AllTime', ...input } as never,
  });
  const q = capturedQueries[0];
  const { rows } = await db.query<{ id: number }>(q.text, q.values as never[]);
  return rows.map((r) => r.id).sort((a, b) => a - b);
}

describe('getModelsRaw with allowCommercialUse', () => {
  it('leaves out a model whose shown version is on a non-commercial base', async () => {
    expect(await feedIds({ allowCommercialUse: ['Image'] })).toEqual([
      COMMERCIAL,
      NC_OLDER,
      NC_DRAFT,
      NC_PRIVATE,
    ]);
  });

  it('counts that model as allowing no commercial use', async () => {
    expect(await feedIds({ allowCommercialUse: ['None'] })).toEqual([NC_LATEST, NONE]);
  });

  it('takes both kinds when asked for either', async () => {
    expect(await feedIds({ allowCommercialUse: ['Image', 'None'] })).toEqual([1, 2, 3, 4, 5, 6]);
  });

  // The card shows the first published version the feed's version filters leave, so the license
  // is that version's.
  it('judges the version the base-model filter shows', async () => {
    expect(await feedIds({ allowCommercialUse: ['Image'], baseModels: ['SDXL 1.0'] })).toEqual([
      COMMERCIAL,
      NC_LATEST,
      NC_OLDER,
      NC_DRAFT,
      NC_PRIVATE,
    ]);
    capturedQueries.length = 0;
    expect(await feedIds({ allowCommercialUse: ['None'], baseModels: [NON_COMMERCIAL] })).toEqual([
      NC_LATEST,
      NC_OLDER,
    ]); // NC_PRIVATE's version on that base is Private: no card
  });

  it('judges the version listed in modelVersionIds', async () => {
    expect(await feedIds({ allowCommercialUse: ['Image'], modelVersionIds: [10, 21] })).toEqual([
      COMMERCIAL,
      NC_LATEST,
    ]);
  });

  it('skips a Private version where the feed shows Public versions only', async () => {
    expect(await feedIds({ allowCommercialUse: ['Image'] })).toContain(NC_PRIVATE);
    capturedQueries.length = 0;
    expect(await feedIds({ allowCommercialUse: ['Image'], ids: [NC_PRIVATE] })).toEqual([]);
  });
});

// The model page and search show that term off while merges are off, whatever is stored.
describe('getModelsRaw with allowDifferentLicense', () => {
  it('leaves out a model whose merges are off', async () => {
    expect(await feedIds({ allowDifferentLicense: true })).not.toContain(NONE);
  });

  it('counts that model as requiring the same permissions on merges', async () => {
    expect(await feedIds({ allowDifferentLicense: false })).toEqual([NONE]);
  });
});
