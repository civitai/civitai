import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import {
  isWeightsLockedStorageKey,
  lockedTrainingWorkflowIds,
} from '~/server/services/weights-lock.service';

/**
 * docs/features/weights-lock.md: the locked sets are re-read on every cache miss, and with Redis
 * down on every call, so neither read may scan ModelVersion, Model or ModelFile. The partial index
 * serves only a predicate that matches it as a literal, and the planner picks it only with the
 * expression statistics that show how few versions are locked.
 */

const migration = (dir: string) =>
  readFileSync(`packages/civitai-db-schema/prisma/migrations/${dir}/migration.sql`, 'utf8');

let db: PGlite;
const captured: { text: string; values: unknown[] }[] = [];

beforeAll(async () => {
  db = new PGlite();
  // The production indexes these reads can use, besides the one under test.
  await db.exec(`
    CREATE TABLE "Model" (id int PRIMARY KEY, meta jsonb NOT NULL DEFAULT '{}');
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "modelId" int NOT NULL, meta jsonb NOT NULL DEFAULT '{}',
      flags int NOT NULL DEFAULT 0
    );
    CREATE TABLE "ModelFile" (
      id serial PRIMARY KEY, "modelVersionId" int NOT NULL, type text NOT NULL, url text NOT NULL,
      metadata jsonb
    );
    CREATE INDEX "ModelFile_modelVersionId_idx" ON "ModelFile" USING hash ("modelVersionId");
    CREATE INDEX "ModelFile_type_idx" ON "ModelFile" (type);
  `);
  // Production's shape at a smaller scale: many versions, a few locked, a training-data file on some.
  await db.exec(`
    INSERT INTO "Model" (id, meta)
      SELECT i, jsonb_build_object('trainingStudioWorkflowId', 'wf-m' || i) FROM generate_series(1, 20000) i;
    INSERT INTO "ModelVersion" (id, "modelId", meta, flags)
      SELECT i, i, jsonb_build_object('trainingWorkflowId', 'wf-v' || i), CASE WHEN i % 5000 = 0 THEN 128 ELSE i % 64 END
      FROM generate_series(1, 20000) i;
    INSERT INTO "ModelFile" ("modelVersionId", type, url, metadata)
      SELECT i, CASE WHEN i % 10 = 0 THEN 'Training Data' ELSE 'Model' END, 'https://f/' || i,
        jsonb_build_object('trainingResults', jsonb_build_object('workflowId', 'wf-f' || i))
      FROM generate_series(1, 20000) i;
    ANALYZE;
  `);
  installFakeCacheRedis();
  const capture = async (sql: { text: string; values: unknown[] }) => {
    captured.push(sql);
    return [];
  };
  dbMock.dbRead.$queryRaw.mockImplementation(capture as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(capture as never);
  await lockedTrainingWorkflowIds(['wf-1']);
  await isWeightsLockedStorageKey('some/key');
});
afterAll(() => db.close());

// A prepared statement can switch to a generic plan, which never matches a parameter to the index
// predicate; plan as that would.
const scannedTables = async () => {
  await db.exec('SET plan_cache_mode = force_generic_plan');
  const scans: string[] = [];
  for (const [i, { text, values }] of captured.entries()) {
    await db.exec(`PREPARE locked_read_${i} AS ${text}`);
    const args = values.length ? `(${values.map((v) => `'${String(v)}'`).join(', ')})` : '';
    const { rows } = await db.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN EXECUTE locked_read_${i}${args}`
    );
    await db.exec(`DEALLOCATE locked_read_${i}`);
    for (const { 'QUERY PLAN': line } of rows) {
      const scan = /Seq Scan on "(Model|ModelVersion|ModelFile)"/.exec(line);
      if (scan) scans.push(scan[1]);
    }
  }
  return scans;
};

describe('the weights-lock reads and "ModelVersion_weightsLocked_idx"', () => {
  it('reads both locked sets', () => {
    expect(captured).toHaveLength(2);
  });

  it('control: without the index, both reads scan ModelVersion', async () => {
    expect(new Set(await scannedTables())).toContain('ModelVersion');
  });

  it('with the migration applied, neither read scans ModelVersion, Model or ModelFile', async () => {
    await db.exec(migration('20280107120000_model_version_weights_locked_idx'));
    await db.exec(migration('20280107120100_model_version_weights_locked_stats'));
    expect(await scannedTables()).toEqual([]);
  });
});
