import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import {
  recordTensorDtypeBytes,
  type RecordTensorDtypeBytesDeps,
} from '~/server/jobs/record-tensor-dtype-bytes';

/** The job over real `ModelFile` rows. Reading a file's header is the boundary it is given. */

const NOW = new Date('2026-12-01T12:00:00Z');
const LONG_AGO = '2026-11-01T00:00:00Z';
const CHECKPOINT = 1;
const LORA = 2;

let pg: PGlite;
const db = pgliteKysely(() => pg);

let cursor: number | undefined;
let unreadable: Set<number>;
const readDtypeBytes = vi.fn<RecordTensorDtypeBytesDeps['readDtypeBytes']>(async (file) => {
  if (unreadable.has(file.id)) throw new Error('range request failed');
  return { BF16: file.id * 1000, F32: 8 };
});

const deps: RecordTensorDtypeBytesDeps = {
  dbRead: db,
  dbWrite: db,
  loadCursor: async () => cursor,
  saveCursor: async (fileId) => void (cursor = fileId),
  readDtypeBytes,
};

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TABLE "Model" (id int PRIMARY KEY, type text NOT NULL);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL);
    CREATE TABLE "ModelFile" (
      id int PRIMARY KEY, "modelVersionId" int NOT NULL, name text NOT NULL, url text NOT NULL,
      "sizeKB" float NOT NULL, type text NOT NULL, metadata jsonb, "createdAt" timestamp NOT NULL,
      "tensorDtypeBytes" jsonb
    );
    INSERT INTO "Model" VALUES (${CHECKPOINT}, 'Checkpoint'), (${LORA}, 'LORA');
    INSERT INTO "ModelVersion" VALUES (${CHECKPOINT}, ${CHECKPOINT}), (${LORA}, ${LORA});
  `);
});
afterAll(() => pg.close());

beforeEach(async () => {
  vi.clearAllMocks();
  cursor = undefined;
  unreadable = new Set();
  await pg.exec(`TRUNCATE "ModelFile"`);
});

const seed = (
  id: number,
  file: { version?: number; type?: string; name?: string; createdAt?: string } = {}
) =>
  pg.query(
    `INSERT INTO "ModelFile" VALUES ($1, $2, $3, 'https://files.test/model', 1024, $4, NULL, $5, NULL)`,
    [
      id,
      file.version ?? CHECKPOINT,
      file.name ?? 'model.safetensors',
      file.type ?? 'Model',
      file.createdAt ?? LONG_AGO,
    ]
  );

const stored = async () =>
  Object.fromEntries(
    (
      await pg.query<{ id: number; tensorDtypeBytes: unknown }>(
        `SELECT id, "tensorDtypeBytes" FROM "ModelFile" WHERE "tensorDtypeBytes" IS NOT NULL`
      )
    ).rows.map((row) => [row.id, row.tensorDtypeBytes])
  );

describe('recordTensorDtypeBytes', () => {
  it("stores a checkpoint weight file's dtype bytes and leaves every other file alone", async () => {
    await seed(1);
    await seed(2, { type: 'VAE' });
    await seed(3, { version: LORA });
    await seed(4, { name: 'model.ckpt' });
    await seed(5, { type: 'Diffusion Model', name: 'model.gguf' });

    await recordTensorDtypeBytes(NOW, deps);

    expect(await stored()).toEqual({
      1: { BF16: 1000, F32: 8 },
      5: { BF16: 5000, F32: 8 },
    });
  });

  it('leaves a file uploaded moments ago for a later run', async () => {
    await seed(1);
    await seed(2, { createdAt: NOW.toISOString() });

    await recordTensorDtypeBytes(NOW, deps);
    expect(Object.keys(await stored())).toEqual(['1']);

    await recordTensorDtypeBytes(new Date(NOW.getTime() + 60 * 60 * 1000), deps);
    expect(Object.keys(await stored())).toEqual(['1', '2']);
    expect(readDtypeBytes).toHaveBeenCalledTimes(2);
  });

  it('carries on past a file it cannot read', async () => {
    await seed(1);
    await seed(2);
    unreadable.add(1);

    const result = await recordTensorDtypeBytes(NOW, deps);

    expect(await stored()).toEqual({ 2: { BF16: 2000, F32: 8 } });
    expect(result).toMatchObject({ recorded: 1, failed: 1 });
  });
});
