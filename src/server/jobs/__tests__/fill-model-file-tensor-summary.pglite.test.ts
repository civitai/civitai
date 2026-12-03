import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { queuedFilesQuery } from '~/server/jobs/fill-model-file-tensor-summary';

// The job's queue query, run against Postgres with the real queue-index migration, so a dropped
// filter or a predicate the index no longer matches fails here.

const INDEX_MIGRATION = join(
  process.cwd(),
  'packages/civitai-db-schema/prisma/migrations/20280103120100_model_file_tensor_summary_pending_idx/migration.sql'
);

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "ModelFile" (
      id int PRIMARY KEY, url text, name text, type text, metadata jsonb, "sizeKB" float8,
      "dataPurged" bool DEFAULT false, "replacedAt" timestamp, "scannedAt" timestamp,
      "tensorSummary" jsonb
    );
    INSERT INTO "ModelFile" (id, name, type, "scannedAt", "tensorSummary") VALUES
      (1, 'queued.safetensors', 'Model', now(), NULL),
      (2, 'unscanned.safetensors', 'Model', NULL, NULL),
      (3, 'filled.safetensors', 'Model', now(), '{"version": 1, "precision": "bf16"}'),
      (4, 'marked.safetensors', 'Model', now(), '{"version": 1, "error": "unsupported format"}'),
      (5, 'training.zip', 'Training Data', now(), NULL),
      (6, 'pruned.safetensors', 'Pruned Model', now(), NULL),
      (7, 'unet.safetensors', 'UNet', now(), NULL);
  `);
  // CONCURRENTLY can't run in a transaction block, which PGlite's exec uses for several statements.
  await db.exec(readFileSync(INDEX_MIGRATION, 'utf8').replace('CONCURRENTLY ', ''));
});
afterAll(() => db.close());

describe('the fill job queue', () => {
  it('takes scanned weight files with no summary, newest first', async () => {
    const { sql, parameters } = queuedFilesQuery().compile();
    const { rows } = await db.query<{ id: number }>(sql, [...parameters]);
    expect(rows.map((r) => r.id)).toEqual([7, 6, 1]);
  });

  it('can be answered from the queue index', async () => {
    const { sql, parameters } = queuedFilesQuery().compile();
    await db.exec('SET enable_seqscan = off');
    const { rows } = await db.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, [...parameters]);
    expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(
      'ModelFile_tensorSummary_pending_idx'
    );
  });
});
