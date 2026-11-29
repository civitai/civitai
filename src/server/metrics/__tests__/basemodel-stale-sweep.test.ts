import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { sweepStaleBaseModelRows } from '~/server/metrics/basemodel.metrics';

/**
 * A version relabelled or unpublished by a write that moves no metrics is never picked up by the
 * job's affected-model query, so the job also sweeps the table a slice at a time.
 */

let pg: PGlite;
let cursor: unknown;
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
  await pg.exec(`
    DELETE FROM "ModelVersion"; DELETE FROM "ModelBaseModelMetric";
    INSERT INTO "ModelVersion" VALUES
      (1, 10, 'SDXL 1.0', 'Published'), (2, 10, 'Krea 2', 'Published'),
      (3, 20, 'Flux.1 D', 'Published'),
      (4, 30, 'Krea 2', 'Published');
    INSERT INTO "ModelBaseModelMetric" VALUES
      (10, 'SDXL 1.0', 100), (10, 'Krea 2', 38000), (20, 'Flux.1 D', 50), (30, 'Krea 2', 7);
    -- Relabelled and unpublished by raw writes: no metric row changed.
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

  it('starts from the first model when there is no cursor', async () => {
    cursor = undefined;
    await expect(sweepStaleBaseModelRows(ctx(), 10)).resolves.toBeUndefined();

    expect(await rows()).toEqual(['10:SDXL 1.0', '20:Flux.1 D']);
  });
});
