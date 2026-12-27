import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { baseModelMetrics, sweepStaleBaseModelRows } from '~/server/metrics/basemodel.metrics';

/**
 * A version relabelled or unpublished by a write that moves no metrics is never picked up by the
 * job's affected-model query, so the job also sweeps the models a slice at a time.
 */

let pg: PGlite;
let cursor: unknown;
const queueUpdate = vi.spyOn(baseModelMetrics, 'queueUpdate').mockResolvedValue(undefined);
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
    CREATE TABLE "Model" (id int PRIMARY KEY);
    CREATE TABLE "ModelVersionMetric" ("modelVersionId" int PRIMARY KEY);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int, "baseModel" text, status text);
    CREATE TABLE "ModelBaseModelMetric" (
      "modelId" int, "baseModel" text, "downloadCount" int, PRIMARY KEY ("modelId", "baseModel")
    );
  `);
  // The cursor's KeyValue row, as dbKV reads and upserts it on the primary.
  dbMock.dbWrite.keyValue.findUnique.mockImplementation((async () =>
    cursor === undefined ? null : { value: cursor }) as never);
  dbMock.dbWrite.$executeRawUnsafe.mockImplementation((async (sql: string) => {
    cursor = JSON.parse(/'(-?\d+)'::jsonb/.exec(sql)?.[1] ?? 'null');
    return 1;
  }) as never);
});
afterAll(async () => {
  await pg.close();
});
beforeEach(async () => {
  cursor = undefined;
  queueUpdate.mockClear();
  await pg.exec(`
    DELETE FROM "ModelVersion"; DELETE FROM "ModelBaseModelMetric";
    DELETE FROM "Model"; DELETE FROM "ModelVersionMetric";
    INSERT INTO "Model" VALUES (10), (20), (30);
    INSERT INTO "ModelVersionMetric" VALUES (1), (2), (3), (4);
    INSERT INTO "ModelVersion" VALUES
      (1, 10, 'SDXL 1.0', 'Published'), (2, 10, 'Krea 2', 'Published'),
      (3, 20, 'Flux.1 D', 'Published'),
      (4, 30, 'Krea 2', 'Published');
    INSERT INTO "ModelBaseModelMetric" VALUES
      (10, 'SDXL 1.0', 100), (10, 'Krea 2', 38000), (20, 'Flux.1 D', 50), (30, 'Krea 2', 7);
    -- Unpublished by a raw write: no metric row changed.
    UPDATE "ModelVersion" SET status = 'Draft' WHERE id IN (2, 4);
  `);
});

const rows = async () =>
  (
    await pg.query<{ modelId: number; baseModel: string }>(
      `SELECT "modelId", "baseModel" FROM "ModelBaseModelMetric" ORDER BY 1, 2`
    )
  ).rows.map((r) => `${r.modelId}:${r.baseModel}`);

describe('stale base-model sweep', () => {
  it('drops a stale row in its slice, leaves later models, and saves where it stopped', async () => {
    await sweepStaleBaseModelRows(ctx(), 2);

    expect(await rows()).toEqual(['10:SDXL 1.0', '20:Flux.1 D', '30:Krea 2']);
    expect(cursor).toBe(20);
  });

  it('carries on from the saved cursor, and wraps after the last slice', async () => {
    await sweepStaleBaseModelRows(ctx(), 2);
    await sweepStaleBaseModelRows(ctx(), 2);

    expect(await rows()).toEqual(['10:SDXL 1.0', '20:Flux.1 D']);
    expect(cursor).toBe(0);
  });

  it('a slice larger than what is left sweeps to the end and wraps', async () => {
    await sweepStaleBaseModelRows(ctx(), 10);

    expect(await rows()).toEqual(['10:SDXL 1.0', '20:Flux.1 D']);
    expect(cursor).toBe(0);
  });

  it('queues nothing while every published base has its row (control)', async () => {
    await sweepStaleBaseModelRows(ctx(), 10);

    expect(queueUpdate).not.toHaveBeenCalled();
  });

  it('queues a relabelled model, also when its only row was the old base', async () => {
    await pg.exec(`
      UPDATE "ModelVersion" SET status = 'Published', "baseModel" = 'Anima Turbo' WHERE id IN (2, 4)
    `);

    await sweepStaleBaseModelRows(ctx(), 10);
    expect(await rows()).toEqual(['10:SDXL 1.0', '20:Flux.1 D']);
    expect(queueUpdate.mock.calls).toEqual([[[10, 30]]]);

    // Model 30 has no row left now, and a later pass still finds it.
    queueUpdate.mockClear();
    await sweepStaleBaseModelRows(ctx(), 10);
    expect(queueUpdate.mock.calls).toEqual([[[10, 30]]]);
  });

  it('leaves out a version without stats, which the job could not write a row for', async () => {
    await pg.exec(`
      UPDATE "ModelVersion" SET status = 'Published', "baseModel" = 'Anima Turbo' WHERE id = 4;
      DELETE FROM "ModelVersionMetric" WHERE "modelVersionId" = 4;
    `);

    await sweepStaleBaseModelRows(ctx(), 10);

    expect(queueUpdate).not.toHaveBeenCalled();
  });
});
