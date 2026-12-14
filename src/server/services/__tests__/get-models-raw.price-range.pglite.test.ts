import { PGlite } from '@electric-sql/pglite';
import { accessPrice } from '@civitai/buzz';
import type { ModelVersionTerms } from '@civitai/buzz';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getModelsRaw } from '~/server/services/model.service';
import { paidAccessPriceSql } from '~/server/services/paid-access-sql';
import { redisMock } from '~/__tests__/mocks/redis.mock';

/**
 * The price range keeps a model when a live gate on one of its Published versions is priced in
 * range. Without a minimum, a free Published version counts as a price of 0. The feed query is
 * captured as built and run against PGlite.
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

const FREE = 1; // one free version
const DOWNLOAD_500 = 2; // download priced 500
const DOWNLOAD_1500 = 3; // download priced 1500
const GENERATION_800 = 4; // no download price; a paid generation grant at 800
const FREE_GENERATION = 5; // only a free generation grant: no list price
const FREE_AND_2000 = 6; // a free version beside one priced 2000
const EXPIRED_500 = 7; // its only gate, priced 500, ended yesterday
const DRAFT_500 = 8; // the version priced 500 is a Draft; its Published one is 5000
const PRIVATE_FREE = 9; // its only free version is Private; its Public one is priced 5000
const PRIVATE_PRICED = 10; // its version priced 500 is Private; its Public one is priced 5000

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ModelModifier" AS ENUM ('Archived', 'TakenDown');
    CREATE TYPE "ModelStatus" AS ENUM ('Draft', 'Published');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Private');
    CREATE TABLE "Model" (
      id int PRIMARY KEY, "nsfwLevel" int DEFAULT 0, name text, "sfwName" text, "coverImageId" int, "sfwCoverImageId" int,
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
      availability "Availability" NOT NULL DEFAULT 'Public'
    );
    CREATE TABLE "PaidAccess" (
      "entityType" text, "entityId" int, "endsAt" timestamp, "timeframeDays" int, terms jsonb,
      PRIMARY KEY ("entityType", "entityId")
    );
    CREATE TABLE "TagsOnModels" ("modelId" int, "tagId" int);
    INSERT INTO "Model" (id, name)
      SELECT i, 'm' || i FROM generate_series(1, 10) i;
    INSERT INTO "ModelMetric" ("modelId") SELECT i FROM generate_series(1, 10) i;
    INSERT INTO "ModelVersion" (id, "modelId", status) VALUES
      (10, ${FREE}, 'Published'),
      (20, ${DOWNLOAD_500}, 'Published'),
      (30, ${DOWNLOAD_1500}, 'Published'),
      (40, ${GENERATION_800}, 'Published'),
      (50, ${FREE_GENERATION}, 'Published'),
      (60, ${FREE_AND_2000}, 'Published'), (61, ${FREE_AND_2000}, 'Published'),
      (70, ${EXPIRED_500}, 'Published'),
      (80, ${DRAFT_500}, 'Draft'), (81, ${DRAFT_500}, 'Published'),
      (90, ${PRIVATE_FREE}, 'Published');
    INSERT INTO "ModelVersion" (id, "modelId", status, availability) VALUES
      (91, ${PRIVATE_FREE}, 'Published', 'Private'),
      (100, ${PRIVATE_PRICED}, 'Published', 'Private'),
      (101, ${PRIVATE_PRICED}, 'Published', 'Public');
    INSERT INTO "PaidAccess" ("entityType", "entityId", "endsAt", "timeframeDays", terms) VALUES
      ('ModelVersion', 20, NULL, NULL, '{"download": {"price": 500}}'),
      ('ModelVersion', 30, NULL, NULL, '{"download": {"price": 1500}}'),
      ('ModelVersion', 40, NULL, NULL, '{"generation": {"price": 800}}'),
      ('ModelVersion', 50, NULL, NULL, '{"generation": {"free": true, "price": 300}}'),
      ('ModelVersion', 61, NULL, NULL, '{"download": {"price": 2000}}'),
      ('ModelVersion', 70, now() - interval '1 day', 7, '{"download": {"price": 500}}'),
      ('ModelVersion', 80, NULL, NULL, '{"download": {"price": 500}}'),
      ('ModelVersion', 81, NULL, NULL, '{"download": {"price": 5000}}'),
      ('ModelVersion', 90, NULL, NULL, '{"download": {"price": 5000}}'),
      ('ModelVersion', 100, NULL, NULL, '{"download": {"price": 500}}'),
      ('ModelVersion', 101, NULL, NULL, '{"download": {"price": 5000}}');
  `);
});
afterAll(() => db.close());
beforeEach(() => {
  capturedQueries.length = 0;
});

async function feedIds(input: Record<string, unknown>, publicVersionsOnly?: boolean) {
  await getModelsRaw({
    input: { browsingLevel: 1, take: 20, sort: 'Newest', period: 'AllTime', ...input } as never,
    publicVersionsOnly,
  });
  const q = capturedQueries[0];
  const { rows } = await db.query<{ id: number }>(q.text, q.values as never[]);
  return rows.map((r) => r.id).sort((a, b) => a - b);
}

describe('getModelsRaw with a price range', () => {
  it('keeps paid models priced in range, by download or paid generation price', async () => {
    expect(await feedIds({ priceMin: 1, priceMax: 1000 })).toEqual([DOWNLOAD_500, GENERATION_800]);
  });

  it('with only a minimum, keeps a model if any of its versions reaches it', async () => {
    expect(await feedIds({ priceMin: 1000 })).toEqual([
      DOWNLOAD_1500,
      FREE_AND_2000,
      DRAFT_500,
      PRIVATE_FREE,
      PRIVATE_PRICED,
    ]);
  });

  // An expired gate leaves its version free, so it counts as 0 too. A free generation grant is a
  // gate with no list price: neither free nor in range.
  it('with only a maximum, keeps free models alongside the paid ones in range', async () => {
    expect(await feedIds({ priceMax: 600 })).toEqual([
      FREE,
      DOWNLOAD_500,
      FREE_AND_2000,
      EXPIRED_500,
    ]);
  });

  it('with a maximum of 0, keeps the free models only', async () => {
    expect(await feedIds({ priceMax: 0 })).toEqual([FREE, FREE_AND_2000, EXPIRED_500]);
  });

  // Signed out the feed shows Public versions only, so a Private free version is not a price of 0
  // there; a feed pinned to ids shows Private versions unless it asks for Public ones only.
  it('counts a Private free version only where the feed shows Private versions', async () => {
    expect(await feedIds({ priceMax: 600 })).not.toContain(PRIVATE_FREE);
    capturedQueries.length = 0;
    expect(await feedIds({ priceMax: 600, ids: [PRIVATE_FREE] })).toEqual([PRIVATE_FREE]);
    capturedQueries.length = 0;
    expect(await feedIds({ priceMax: 600, ids: [PRIVATE_FREE] }, true)).toEqual([]);
  });

  // The same for a priced version: a Private one priced in range does not match where the feed
  // shows Public versions only, so the card never lists only out-of-range prices.
  it('counts a Private priced version only where the feed shows Private versions', async () => {
    expect(await feedIds({ priceMin: 1, priceMax: 1000 })).not.toContain(PRIVATE_PRICED);
    capturedQueries.length = 0;
    expect(await feedIds({ priceMin: 1, priceMax: 1000, ids: [PRIVATE_PRICED] })).toEqual([
      PRIVATE_PRICED,
    ]);
    capturedQueries.length = 0;
    expect(await feedIds({ priceMin: 1, priceMax: 1000, ids: [PRIVATE_PRICED] }, true)).toEqual([]);
  });

  it('applies no price filter when neither bound is set', async () => {
    expect(await feedIds({})).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

describe('paidAccessPriceSql', () => {
  // Written by hand or by an older write path: a string price, a fractional one, a free grant.
  const terms: unknown[] = [
    { download: { price: 500 } },
    { generation: { price: 800 } },
    { download: { price: 500 }, generation: { price: 800 } },
    { generation: { free: true, price: 300 } },
    { generation: { price: 150.5 } },
    { download: { price: 'n/a' }, generation: { price: 800 } },
    {},
  ];

  it('prices every gate as accessPrice does, and never errors on a malformed one', async () => {
    const rows = Prisma.join(terms.map((t, i) => Prisma.sql`(${i}, ${JSON.stringify(t)}::jsonb)`));
    const sql = Prisma.sql`SELECT id, ${paidAccessPriceSql}::float8 AS price
      FROM (VALUES ${rows}) AS pa(id, terms) ORDER BY id`;
    const { rows: priced } = await db.query<{ price: number | null }>(
      sql.text,
      sql.values as never[]
    );

    // accessPrice trusts its types; the string price is the one row SQL must skip instead.
    const expected = terms.map((t) => {
      const price = accessPrice(t as ModelVersionTerms);
      return typeof price === 'number' ? price : null;
    });
    expected[5] = 800;
    expect(priced.map((r) => r.price)).toEqual(expected);
  });
});
