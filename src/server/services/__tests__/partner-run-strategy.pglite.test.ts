import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  syncOnDemandRunStrategies,
  upsertPartnerRunStrategies,
} from '~/server/services/partner-run-strategy';

/**
 * A partner run URL follows the version's own license (civitai/civitai#11417): its model must allow
 * Rent or Sell, and a version on a non-commercial base model allows neither, whatever its model
 * stores. Both writers of RunStrategy are run against PGlite: the supported-models upsert and the
 * on-demand sync, over the OnDemandRunStrategy view as production defines it.
 */
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const RENT_SDXL = 1; // model allows Rent, version on SDXL 1.0
const RENT_CASCADE = 2; // the same model, version on Stable Cascade (non-commercial)
const IMAGE_SDXL = 3; // model allows Image only
const SELL_FLUX_DEV = 4; // model allows Sell, version on Flux.1 D

const PERSONAL_LISTED = 6; // a supported-models partner for personal use
const PARTNER = 7; // a supported-models partner
const ON_DEMAND = 8; // an on-demand partner
const PERSONAL = 9; // an on-demand partner for personal use

let db: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  db = await startPglitePrisma(`
    CREATE TYPE "CommercialUse" AS ENUM ('None', 'Image', 'RentCivit', 'Rent', 'Sell');
    CREATE TYPE "ModelStatus" AS ENUM ('Draft', 'Published');
    CREATE TABLE "Model" (
      id int PRIMARY KEY, "allowCommercialUse" "CommercialUse"[] NOT NULL,
      status "ModelStatus" NOT NULL DEFAULT 'Published', type text NOT NULL DEFAULT 'LORA',
      nsfw bool NOT NULL DEFAULT false, poi bool NOT NULL DEFAULT false
    );
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "modelId" int NOT NULL, "baseModel" text NOT NULL,
      "updatedAt" timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE "Partner" (
      id int PRIMARY KEY, "onDemand" bool NOT NULL DEFAULT false, "onDemandStrategy" text,
      "onDemandTypes" text[] NOT NULL DEFAULT '{}', "onDemandBaseModels" text[] NOT NULL DEFAULT '{}',
      nsfw bool NOT NULL DEFAULT false, personal bool NOT NULL DEFAULT false,
      "createdAt" timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE "RunStrategy" (
      "modelVersionId" int, "partnerId" int, url text NOT NULL,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      PRIMARY KEY ("modelVersionId", "partnerId")
    );
    CREATE VIEW "OnDemandRunStrategy" AS
      SELECT p.id AS "partnerId", mv.id AS "modelVersionId",
        replace(p."onDemandStrategy", '{modelVersionId}', mv.id::text) AS url,
        mv."updatedAt" AS "modelVersionLastUpdated", p."createdAt" AS "partnerCreatedAt"
      FROM "ModelVersion" mv
      JOIN "Model" m ON m.id = mv."modelId" AND m.status = 'Published'
      JOIN "Partner" p ON p."onDemand" = true AND p."onDemandStrategy" IS NOT NULL
        AND m.type = ANY(p."onDemandTypes") AND mv."baseModel" = ANY(p."onDemandBaseModels")
      WHERE (p.nsfw = true OR m.nsfw = false) AND m.poi = false
        AND (p.personal OR m."allowCommercialUse" && ARRAY['Rent'::"CommercialUse", 'Sell'::"CommercialUse"]);
    INSERT INTO "Model" (id, "allowCommercialUse") VALUES (10, '{Rent}'), (30, '{Image}'), (40, '{Sell}');
    INSERT INTO "ModelVersion" (id, "modelId", "baseModel") VALUES
      (${RENT_SDXL}, 10, 'SDXL 1.0'),
      (${RENT_CASCADE}, 10, 'Stable Cascade'),
      (${IMAGE_SDXL}, 30, 'SDXL 1.0'),
      (${SELL_FLUX_DEV}, 40, 'Flux.1 D');
    INSERT INTO "Partner" (id, "onDemand", "onDemandStrategy", "onDemandTypes", "onDemandBaseModels", personal) VALUES
      (${PERSONAL_LISTED}, false, NULL, '{}', '{}', true),
      (${PARTNER}, false, NULL, '{}', '{}', false),
      (${ON_DEMAND}, true, 'https://run.example.test/{modelVersionId}', '{LORA}', '{SDXL 1.0,Stable Cascade,Flux.1 D}', false),
      (${PERSONAL}, true, 'https://run.example.test/{modelVersionId}', '{LORA}', '{SDXL 1.0,Stable Cascade,Flux.1 D}', true);
  `);
});
afterAll(() => db.stop());
beforeEach(() => db.pg.exec('DELETE FROM "RunStrategy"'));

async function runVersionIds(partnerId: number) {
  const { rows } = await db.pg.query<{ modelVersionId: number }>(
    `SELECT "modelVersionId" FROM "RunStrategy" WHERE "partnerId" = ${partnerId} ORDER BY 1`
  );
  return rows.map((r) => r.modelVersionId);
}

describe('upsertPartnerRunStrategies', () => {
  it('keeps only the versions licensed for renting or selling', async () => {
    await upsertPartnerRunStrategies(
      db.prisma,
      PARTNER,
      [RENT_SDXL, RENT_CASCADE, IMAGE_SDXL, SELL_FLUX_DEV].map((modelVersionId) => ({
        modelVersionId,
        runUrl: `https://run.example.test/${modelVersionId}`,
      }))
    );
    expect(await runVersionIds(PARTNER)).toEqual([RENT_SDXL, SELL_FLUX_DEV]);
  });
});

describe('syncOnDemandRunStrategies', () => {
  it('adds no row for a version on a non-commercial base, except for a personal partner', async () => {
    await syncOnDemandRunStrategies(db.prisma, new Date(0));
    expect(await runVersionIds(ON_DEMAND)).toEqual([RENT_SDXL, SELL_FLUX_DEV]);
    expect(await runVersionIds(PERSONAL)).toEqual([
      RENT_SDXL,
      RENT_CASCADE,
      IMAGE_SDXL,
      SELL_FLUX_DEV,
    ]);
  });

  it('removes an existing row for a version on a non-commercial base', async () => {
    await db.pg.exec(`INSERT INTO "RunStrategy" ("modelVersionId", "partnerId", url) VALUES
      (${RENT_CASCADE}, ${ON_DEMAND}, 'old'), (${RENT_SDXL}, ${ON_DEMAND}, 'old')`);
    // Nothing changed since: only the removal runs.
    await syncOnDemandRunStrategies(db.prisma, new Date(Date.now() + 60_000));
    expect(await runVersionIds(ON_DEMAND)).toEqual([RENT_SDXL]);
  });

  it('removes a row on a non-commercial base for a partner that is not on-demand, and keeps the rest', async () => {
    // Rows written before the upsert skipped non-commercial bases.
    await db.pg.exec(`INSERT INTO "RunStrategy" ("modelVersionId", "partnerId", url) VALUES
      (${RENT_CASCADE}, ${PARTNER}, 'old'), (${RENT_SDXL}, ${PARTNER}, 'old'),
      (${RENT_CASCADE}, ${PERSONAL_LISTED}, 'old'), (${RENT_CASCADE}, ${PERSONAL}, 'old'),
      (${RENT_SDXL}, ${ON_DEMAND}, 'old')`);
    await syncOnDemandRunStrategies(db.prisma, new Date(Date.now() + 60_000));
    expect(await runVersionIds(PARTNER)).toEqual([RENT_SDXL]);
    expect(await runVersionIds(PERSONAL_LISTED)).toEqual([RENT_CASCADE]);
    expect(await runVersionIds(PERSONAL)).toEqual([RENT_CASCADE]);
    expect(await runVersionIds(ON_DEMAND)).toEqual([RENT_SDXL]);
  });
});
