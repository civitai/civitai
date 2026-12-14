import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { queuedFilesQuery, retryFilesQuery } from '~/server/jobs/fill-model-file-tensor-summary';
import {
  queueTensorSummaryReads,
  storeTensorSummary,
} from '~/server/services/tensor-metadata.service';
import type { ModelTensorSummary } from '~/utils/model-tensor-metadata';

// The job's queries and the conditional write, run against Postgres, so a dropped filter or a
// write guard that matches too much fails here.

const MODEL_FILE = `
  CREATE TABLE "ModelFile" (
    id int PRIMARY KEY, "modelVersionId" int, url text, name text, type text, metadata jsonb,
    "sizeKB" float8, "dataPurged" bool DEFAULT false, "replacedAt" timestamp(3),
    "scannedAt" timestamp(3), "tensorSummary" jsonb
  );`;

describe('the backfill query', () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`${MODEL_FILE}
      CREATE TABLE "Model" (id int PRIMARY KEY, type text);
      CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int);
      INSERT INTO "Model" VALUES (1, 'Checkpoint'), (2, 'LORA'), (3, 'Upscaler');
      INSERT INTO "ModelVersion" VALUES (10, 1), (20, 2), (30, 3);
      INSERT INTO "ModelFile" (id, "modelVersionId", name, type, "scannedAt", "tensorSummary") VALUES
        (1, 10, 'before-cursor.safetensors', 'Model', now(), NULL),
        (2, 10, 'queued.safetensors', 'Model', now(), NULL),
        (3, 10, 'unscanned.safetensors', 'Model', NULL, NULL),
        (4, 10, 'filled.safetensors', 'Model', now(), '{"version": 1, "precision": "bf16"}'),
        (5, 10, 'training.zip', 'Training Data', now(), NULL),
        (6, 10, 'pruned.safetensors', 'Pruned Model', now(), NULL),
        (7, 20, 'lora.safetensors', 'Model', now(), NULL),
        (8, 20, 'unet-on-a-lora.safetensors', 'UNet', now(), NULL),
        (9, 10, 'diffusion.safetensors', 'Diffusion Model', now(), NULL),
        (10, 10, 'after-end.safetensors', 'Model', now(), NULL),
        (11, 10, 'due.safetensors', 'Model', now(), '{"version": 1, "error": "503", "retryable": true, "attempts": 1, "retryAt": "2026-12-01T00:00:00Z"}'),
        (12, 10, 'not-due.safetensors', 'Model', now(), '{"version": 1, "error": "503", "retryable": true, "attempts": 1, "retryAt": "2026-12-03T00:00:00Z"}'),
        (13, 20, 'due-lora.safetensors', 'Model', now(), '{"version": 1, "error": "503", "retryable": true, "attempts": 1, "retryAt": "2026-12-01T00:00:00Z"}'),
        (14, 10, 'unreadable.safetensors', 'Model', now(), '{"version": 1, "error": "bad header"}'),
        (15, 30, 'upscaler.safetensors', 'Model', now(), NULL),
        (16, 30, 'upscaler.yaml', 'Config', now(), NULL),
        (17, 30, 'due-upscaler.safetensors', 'Model', now(), '{"version": 1, "error": "503", "retryable": true, "attempts": 1, "retryAt": "2026-12-01T00:00:00Z"}');
    `);
  });
  afterAll(() => db.close());

  it('takes scanned, unfilled checkpoint and standalone weight files between cursor and end', async () => {
    const { sql, parameters } = queuedFilesQuery({ cursor: 1, end: 9 }).compile();
    const { rows } = await db.query<{ id: number }>(sql, [...parameters]);
    expect(rows.map((r) => r.id)).toEqual([2, 6, 8, 9]);
  });

  it('takes an upscaler model file, and not its other files', async () => {
    const { sql, parameters } = queuedFilesQuery({ cursor: 14, end: 17 }).compile();
    const { rows } = await db.query<{ id: number }>(sql, [...parameters]);
    expect(rows.map((r) => r.id)).toEqual([15]);
  });

  it('takes files in scope whose retry marker is due', async () => {
    const { sql, parameters } = retryFilesQuery(new Date('2026-12-02T00:00:00Z')).compile();
    const { rows } = await db.query<{ id: number }>(sql, [...parameters]);
    expect(rows.map((r) => r.id)).toEqual([11, 17]);
  });
});

describe('storeTensorSummary', () => {
  const READ_AT = new Date('2026-12-01T00:00:00.000Z');
  const RESCANNED_AT = new Date('2026-12-02T00:00:00.000Z');
  const summary = { precision: 'bf16' } as unknown as ModelTensorSummary;
  const marker = { version: 1, error: '503', retryable: true as const, attempts: 1, retryAt: 'x' };
  let h: Awaited<ReturnType<typeof startPglitePrisma>>;

  beforeAll(async () => {
    h = await startPglitePrisma(MODEL_FILE);
    await h.pg.query(
      `INSERT INTO "ModelFile" (id, "scannedAt", "tensorSummary") VALUES
        (1, $1, NULL), (2, $1, '{"version": 1, "precision": "fp16"}'), (3, $2, NULL),
        (4, $1, $3)`,
      [READ_AT, RESCANNED_AT, marker]
    );
    dbMock.dbWrite.modelFile.updateMany.mockImplementation((args) =>
      h.prisma.modelFile.updateMany(args)
    );
  });
  afterAll(() => h.stop());

  const stored = async (id: number) =>
    (
      await h.pg.query<{ tensorSummary: unknown }>(
        'SELECT "tensorSummary" FROM "ModelFile" WHERE id = $1',
        [id]
      )
    ).rows[0].tensorSummary;

  it('writes a file still empty and on the scan that was read', async () => {
    await storeTensorSummary({ id: 1, scannedAt: READ_AT }, summary);
    expect(await stored(1)).toEqual({ precision: 'bf16', version: 1 });
  });

  it('leaves a summary another writer already stored', async () => {
    await storeTensorSummary({ id: 2, scannedAt: READ_AT }, summary);
    expect(await stored(2)).toEqual({ version: 1, precision: 'fp16' });
  });

  it('leaves a file rescanned since it was read empty', async () => {
    await storeTensorSummary({ id: 3, scannedAt: READ_AT }, summary);
    expect(await stored(3)).toBeNull();
  });

  it('replaces the retry marker it read, and not one another writer has since replaced', async () => {
    const stale = { ...marker, attempts: 2 };
    expect(await storeTensorSummary({ id: 4, scannedAt: READ_AT }, summary, stale)).toBeNull();
    expect(await stored(4)).toEqual(marker);

    await storeTensorSummary({ id: 4, scannedAt: READ_AT }, summary, marker);
    expect(await stored(4)).toEqual({ precision: 'bf16', version: 1 });
  });

  it('skips a file deleted since it was read', async () => {
    await expect(storeTensorSummary({ id: 99, scannedAt: READ_AT }, summary)).resolves.toBeNull();
  });
});

describe('queueTensorSummaryReads', () => {
  let h: Awaited<ReturnType<typeof startPglitePrisma>>;

  beforeAll(async () => {
    h = await startPglitePrisma(`${MODEL_FILE}
      CREATE TYPE "ModelType" AS ENUM ('Checkpoint', 'LORA', 'Upscaler');
      CREATE TABLE "Model" (id int PRIMARY KEY, type "ModelType");
      CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int);
      INSERT INTO "Model" VALUES (1, 'Checkpoint'), (2, 'LORA'), (3, 'Upscaler');
      INSERT INTO "ModelVersion" VALUES (10, 1), (20, 2), (30, 3);
      INSERT INTO "ModelFile" (id, "modelVersionId", type, "scannedAt", "tensorSummary") VALUES
        (1, 10, 'Model', now(), NULL),
        (2, 10, 'Model', now(), '{"version": 1, "precision": "fp16"}'),
        (3, 10, 'Model', NULL, NULL),
        (4, 10, 'VAE', now(), NULL),
        (5, 20, 'Model', now(), NULL),
        (6, 20, 'UNet', now(), NULL),
        (7, 30, 'Model', now(), NULL),
        (8, 30, 'Config', now(), NULL);
    `);
    dbMock.dbWrite.modelFile.updateMany.mockImplementation((args) =>
      h.prisma.modelFile.updateMany(args)
    );
  });
  afterAll(() => h.stop());

  const due = async () =>
    (
      await h.pg.query<{ id: number }>(
        `SELECT id FROM "ModelFile" WHERE "tensorSummary" ->> 'retryable' = 'true' ORDER BY id`
      )
    ).rows.map((r) => r.id);

  it('marks only the scanned, unread files in scope as due', async () => {
    await queueTensorSummaryReads({ fileIds: [1, 2, 3, 4, 5] });
    expect(await due()).toEqual([1]);

    await queueTensorSummaryReads({ modelId: 2 });
    expect(await due()).toEqual([1, 6]);

    await queueTensorSummaryReads({ modelId: 3 });
    expect(await due()).toEqual([1, 6, 7]);
  });
});
