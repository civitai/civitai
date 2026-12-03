import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { upsertPartnerRunStrategies } from '~/server/services/partner-run-strategy';

/**
 * A partner may set a run URL only for a version whose license lets it rent or sell the version:
 * the model allows Rent or Sell, and the version is not on a non-commercial base model.
 */
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const PARTNER = 7;
const RENT_SDXL = 1; // model allows Rent, version on SDXL 1.0
const RENT_KREA = 2; // the same model, version on Flux.1 Krea (non-commercial)
const IMAGE_SDXL = 3; // model allows Image only
const SELL_FLUX_DEV = 4; // model allows Sell, version on Flux.1 D

let db: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  db = await startPglitePrisma(`
    CREATE TYPE "CommercialUse" AS ENUM ('None', 'Image', 'RentCivit', 'Rent', 'Sell');
    CREATE TABLE "Model" (id int PRIMARY KEY, "allowCommercialUse" "CommercialUse"[] NOT NULL);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL, "baseModel" text NOT NULL);
    CREATE TABLE "RunStrategy" (
      "modelVersionId" int, "partnerId" int, url text NOT NULL,
      "createdAt" timestamp NOT NULL DEFAULT now(),
      PRIMARY KEY ("modelVersionId", "partnerId")
    );
    INSERT INTO "Model" (id, "allowCommercialUse") VALUES
      (10, '{Rent}'), (30, '{Image}'), (40, '{Sell}');
    INSERT INTO "ModelVersion" (id, "modelId", "baseModel") VALUES
      (${RENT_SDXL}, 10, 'SDXL 1.0'),
      (${RENT_KREA}, 10, 'Flux.1 Krea'),
      (${IMAGE_SDXL}, 30, 'SDXL 1.0'),
      (${SELL_FLUX_DEV}, 40, 'Flux.1 D');
  `);
});
afterAll(() => db.stop());
beforeEach(() => db.pg.exec('DELETE FROM "RunStrategy"'));

async function runVersionIds() {
  const { rows } = await db.pg.query<{ modelVersionId: number }>(
    `SELECT "modelVersionId" FROM "RunStrategy" WHERE "partnerId" = ${PARTNER} ORDER BY 1`
  );
  return rows.map((r) => r.modelVersionId);
}

describe('upsertPartnerRunStrategies', () => {
  it('keeps only the versions licensed for renting or selling', async () => {
    await upsertPartnerRunStrategies(
      db.prisma,
      PARTNER,
      [RENT_SDXL, RENT_KREA, IMAGE_SDXL, SELL_FLUX_DEV].map((modelVersionId) => ({
        modelVersionId,
        runUrl: `https://run.example.test/${modelVersionId}`,
      }))
    );
    expect(await runVersionIds()).toEqual([RENT_SDXL, SELL_FLUX_DEV]);
  });
});
