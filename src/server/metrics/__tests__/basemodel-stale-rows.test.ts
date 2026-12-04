import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deleteStaleBaseModelRows } from '~/server/metrics/basemodel.metrics';

/**
 * A model is listed under a base model while it has a ModelBaseModelMetric row for it. Once its
 * versions of that base are relabelled or unpublished, the job must drop the row.
 */

let pg: PGlite;
const ctx = () =>
  ({
    jobContext: { checkIfCanceled: () => undefined, on: () => undefined },
    pg: {
      cancellableQuery: async (sql: string, params: unknown[]) => ({
        cancel: () => undefined,
        result: async () => (await pg.query(sql, params)).rows,
      }),
    },
  } as never);

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int, "baseModel" text, status text);
    CREATE TABLE "ModelBaseModelMetric" (
      "modelId" int, "baseModel" text, "downloadCount" int, PRIMARY KEY ("modelId", "baseModel")
    );
  `);
});
afterAll(async () => {
  await pg.close();
});
beforeEach(async () => {
  await pg.exec(`
    DELETE FROM "ModelVersion"; DELETE FROM "ModelBaseModelMetric";
    INSERT INTO "ModelVersion" VALUES
      (1, 10, 'SDXL 1.0', 'Published'),
      (2, 10, 'Krea 2', 'Draft'),        -- relabelled or unpublished: no Published Krea 2 left
      (3, 20, 'Flux.1 D', 'Unpublished'), -- model 20 has no Published version at all
      (4, 30, 'Krea 2', 'Draft');         -- model 30 is not in this batch
    INSERT INTO "ModelBaseModelMetric" VALUES
      (10, 'SDXL 1.0', 100), (10, 'Krea 2', 38000), (20, 'Flux.1 D', 50), (30, 'Krea 2', 7);
  `);
});

const rows = async () =>
  (
    await pg.query<{ modelId: number; baseModel: string }>(
      `SELECT "modelId", "baseModel" FROM "ModelBaseModelMetric" ORDER BY 1, 2`
    )
  ).rows.map((r) => `${r.modelId}:${r.baseModel}`);

describe('base-model metric rows of a processed batch', () => {
  it('drops a base the model no longer has a Published version of, and keeps the rest', async () => {
    await deleteStaleBaseModelRows(ctx(), [10, 20]);

    expect(await rows()).toEqual(['10:SDXL 1.0', '30:Krea 2']);
  });

  it('keeps a base once a version of it is Published again (control)', async () => {
    await pg.exec(`UPDATE "ModelVersion" SET status = 'Published' WHERE id = 2`);

    await deleteStaleBaseModelRows(ctx(), [10]);

    expect(await rows()).toEqual(['10:Krea 2', '10:SDXL 1.0', '20:Flux.1 D', '30:Krea 2']);
  });
});
