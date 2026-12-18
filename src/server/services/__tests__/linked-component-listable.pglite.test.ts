import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getVaeFiles } from '~/server/services/model.service';
import { dataForModelsCache } from '~/server/redis/caches';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { linkedTargetListableSql } from '~/server/services/linked-component-sql';

/**
 * A linked VAE is listed (its files by `getVaeFiles`, its id by `dataForModelsCache`) only when a
 * signed-out visitor could download the version it points at. The SQL runs on PGlite.
 */

vi.mock('~/server/db/pgDb', () => ({ pgDbRead: {}, pgDbWrite: {}, pgDbReadLong: {} }));
vi.mock('~/server/flipt/client', () => ({ isFlipt: vi.fn().mockResolvedValue(false) }));

const PUBLIC = 101;
const DRAFT = 102;
const MODEL_DRAFT = 103;
const PRIVATE = 104;
const EARLY_ACCESS = 105;
const PAID_ENDED = 106;
const GENERATION_ONLY = 107;
const WEIGHTS_LOCKED = 108;
const TAKEN_DOWN = 109;
const ARCHIVED = 110;
const POI = 111;
const MODEL_PRIVATE = 112;
const MODEL_DELETED = 113;
const UNSEARCHABLE = 114;

const gated = {
  'an unpublished version': DRAFT,
  'a version of an unpublished model': MODEL_DRAFT,
  'a Private version': PRIVATE,
  'a version in early access': EARLY_ACCESS,
  'a generation-only version': GENERATION_ONLY,
  'a weights-locked version': WEIGHTS_LOCKED,
  'a version of a taken-down model': TAKEN_DOWN,
  'a version of an archived model': ARCHIVED,
  'a version of a POI model': POI,
  'a version of a Private model': MODEL_PRIVATE,
  'a version of a deleted model': MODEL_DELETED,
};
const listable = {
  'a public version': PUBLIC,
  'an ended paid window': PAID_ENDED,
  'an Unsearchable version': UNSEARCHABLE,
};

// Each target version `v` is on model `v`, with its primary file `v * 10`; host version `v + 1000`
// on model 1 links it as its VAE.
const HOST_MODEL = 1;
const hostOf = (target: number) => target + 1000;
const fileOf = (target: number) => target * 10;

let db: PGlite;
const run = async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const sql = Prisma.sql(strings, ...values);
  return (await db.query(sql.text, sql.values as never[])).rows;
};

beforeAll(async () => {
  db = new PGlite();
  const targets = [...Object.values(gated), ...Object.values(listable)];
  await db.exec(`
    CREATE TYPE "ModelStatus" AS ENUM ('Draft', 'Published', 'Deleted', 'Unpublished');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TYPE "ModelUsageControl" AS ENUM ('Download', 'Generation');
    CREATE TYPE "ModelModifier" AS ENUM ('Archived', 'TakenDown');
    CREATE TABLE "Model" (
      id int PRIMARY KEY, status "ModelStatus" DEFAULT 'Published',
      availability "Availability" DEFAULT 'Public', mode "ModelModifier", poi bool DEFAULT false
    );
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "modelId" int, index int DEFAULT 0, name text DEFAULT 'v',
      "earlyAccessTimeFrame" int DEFAULT 0, "baseModel" text DEFAULT 'SDXL 1.0',
      "baseModelType" text DEFAULT 'Standard', "createdAt" timestamp DEFAULT now(),
      "trainingStatus" text, "publishedAt" timestamp DEFAULT now(),
      status "ModelStatus" DEFAULT 'Published', flags int DEFAULT 0,
      availability "Availability" DEFAULT 'Public', "nsfwLevel" int DEFAULT 1, description text,
      "trainedWords" text[] DEFAULT '{}', "usageControl" "ModelUsageControl" DEFAULT 'Download'
    );
    CREATE TABLE "PaidAccess" (
      "entityType" text, "entityId" int, "endsAt" timestamp, PRIMARY KEY ("entityType", "entityId")
    );
    CREATE TABLE "ModelFile" (id int PRIMARY KEY, "modelVersionId" int, type text);
    CREATE TABLE "RecommendedResource" (id serial PRIMARY KEY, "resourceId" int, "sourceId" int, settings jsonb);
    CREATE TABLE "GenerationCoverage" ("modelVersionId" int, covered bool, "coveredNext" bool);
    CREATE TABLE "ModelHash" ("modelId" int, "modelVersionId" int, hash text, "hashType" text, "fileType" text);
    INSERT INTO "Model" (id) VALUES (${HOST_MODEL});
    INSERT INTO "Model" (id) SELECT unnest(ARRAY[${targets}]);
    INSERT INTO "ModelVersion" (id, "modelId") SELECT t, t FROM unnest(ARRAY[${targets}]) t;
    INSERT INTO "ModelFile" (id, "modelVersionId", type) SELECT t * 10, t, 'Model' FROM unnest(ARRAY[${targets}]) t;
    INSERT INTO "ModelVersion" (id, "modelId", index) SELECT t + 1000, ${HOST_MODEL}, t FROM unnest(ARRAY[${targets}]) t;
    INSERT INTO "RecommendedResource" ("resourceId", "sourceId", settings)
      SELECT t, t + 1000, jsonb_build_object('isLinkedComponent', true, 'componentType', 'VAE', 'fileId', t * 10)
      FROM unnest(ARRAY[${targets}]) t;

    UPDATE "ModelVersion" SET status = 'Draft' WHERE id = ${DRAFT};
    UPDATE "Model" SET status = 'Draft' WHERE id = ${MODEL_DRAFT};
    UPDATE "ModelVersion" SET availability = 'Private' WHERE id = ${PRIVATE};
    INSERT INTO "PaidAccess" VALUES ('ModelVersion', ${EARLY_ACCESS}, now() + interval '3 days');
    INSERT INTO "PaidAccess" VALUES ('ModelVersion', ${PAID_ENDED}, now() - interval '1 day');
    UPDATE "ModelVersion" SET "usageControl" = 'Generation' WHERE id = ${GENERATION_ONLY};
    UPDATE "ModelVersion" SET flags = 128 WHERE id = ${WEIGHTS_LOCKED};
    UPDATE "Model" SET mode = 'TakenDown' WHERE id = ${TAKEN_DOWN};
    UPDATE "Model" SET mode = 'Archived' WHERE id = ${ARCHIVED};
    UPDATE "Model" SET poi = true WHERE id = ${POI};
    UPDATE "Model" SET availability = 'Private' WHERE id = ${MODEL_PRIVATE};
    UPDATE "Model" SET status = 'Deleted' WHERE id = ${MODEL_DELETED};
    UPDATE "ModelVersion" SET availability = 'Unsearchable' WHERE id = ${UNSEARCHABLE};
  `);

  dbMock.dbRead.$queryRaw.mockImplementation(run as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(run as never);
  dbMock.dbRead.modelFile.findMany.mockImplementation(
    (async (args: { where: { modelVersionId: { in: number[] } } }) =>
      (
        await db.query<{ id: number; modelVersionId: number; type: string }>(
          `SELECT id, "modelVersionId", type FROM "ModelFile" WHERE "modelVersionId" = ANY($1::int[]) AND type = 'Model'`,
          [args.where.modelVersionId.in]
        )
      ).rows) as never
  );
});
afterAll(() => db?.close());

const vaeFileIds = async (target: number) =>
  (await getVaeFiles({ vaeIds: [target] })).map((f) => f.id);

// What the cache's refresh writes for the host model.
const cachedVaeId = async (target: number) => {
  const set = redisMock.redis.packed.set;
  set.mockClear();
  await dataForModelsCache.refresh(HOST_MODEL);
  const call = set.mock.calls.find(([key]) => String(key).endsWith(`:${HOST_MODEL}`));
  if (!call) throw new Error('the refresh wrote nothing for the host model');
  const data = call[1] as { versions: { id: number; vaeId: number | null }[] };
  return data.versions.find((v) => v.id === hostOf(target))?.vaeId ?? null;
};

describe('getVaeFiles lists a linked VAE only when its version is publicly downloadable', () => {
  it.each(Object.entries(gated))('leaves out %s', async (_, target) => {
    expect(await vaeFileIds(target)).toEqual([]);
  });

  it.each(Object.entries(listable))('keeps %s', async (_, target) => {
    expect(await vaeFileIds(target)).toEqual([fileOf(target)]);
  });

  it('keeps the listable targets of a mixed batch', async () => {
    const files = await getVaeFiles({ vaeIds: [PUBLIC, DRAFT, EARLY_ACCESS, UNSEARCHABLE] });
    expect(files.map((f) => f.id).sort()).toEqual([fileOf(PUBLIC), fileOf(UNSEARCHABLE)].sort());
  });
});

describe('dataForModelsCache gives a version the vaeId of a linked VAE only when it is publicly downloadable', () => {
  it.each(Object.entries(gated))('none for %s', async (_, target) => {
    expect(await cachedVaeId(target)).toBeNull();
  });

  it.each(Object.entries(listable))('the target for %s', async (_, target) => {
    expect(await cachedVaeId(target)).toBe(target);
  });
});

// feed-go's copy (apps/feed-go/internal/hydrate/linkedlistable.go), which its own tests check every
// listing query uses.
const goListableSql = () => {
  const src = readFileSync('apps/feed-go/internal/hydrate/linkedlistable.go', 'utf8');
  const text = /const linkedTargetListableSQL = `([^`]*)`/.exec(src)?.[1];
  if (!text) throw new Error('linkedTargetListableSQL not found in linkedlistable.go');
  return text;
};
const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();

describe("feed-go's copy of the listable check", () => {
  it("is the same SQL as the app's", () => {
    expect(normalize(goListableSql())).toBe(
      normalize(linkedTargetListableSql(Prisma.raw('__VERSION_ID__')).sql)
    );
  });

  it('keeps exactly the listable targets', async () => {
    const all = [...Object.values(gated), ...Object.values(listable)];
    const { rows } = await db.query<{ id: number }>(
      `SELECT v.id FROM unnest($1::int[]) AS v(id) WHERE ${goListableSql().replace(
        '__VERSION_ID__',
        'v.id'
      )}`,
      [all]
    );
    expect(rows.map((r) => r.id).sort()).toEqual(Object.values(listable).sort());
  });
});
