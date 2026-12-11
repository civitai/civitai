import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import {
  clearSizeLimitedVirusScans,
  clearSizeLimitedVirusScansSchema,
} from '~/server/services/size-limited-virus-scan.service';

let pg: PGlite;
const db = pgliteKysely(() => pg);

beforeAll(async () => {
  pg = await PGlite.create();
  await pg.exec(`
    CREATE TYPE "ScanResultCode" AS ENUM ('Pending', 'Success', 'Danger', 'Error');
    CREATE TABLE "ModelFile" (
      id int PRIMARY KEY, "modelVersionId" int NOT NULL, type text NOT NULL DEFAULT 'Model',
      "virusScanResult" "ScanResultCode" NOT NULL DEFAULT 'Pending',
      "pickleScanResult" "ScanResultCode" NOT NULL DEFAULT 'Success', "rawScanResult" jsonb
    );
  `);
}, 60_000);
afterAll(() => pg?.close());
beforeEach(() => pg.exec('TRUNCATE "ModelFile"'));

const CLAM_STEP = {
  $type: 'modelClamScan',
  output: {
    status: 'limitsExceeded',
    infected: false,
    output: '/scratch/resources/model.safetensors: Heuristics.Limits.Exceeded.MaxFileSize FOUND\n',
  },
};
const PICKLE_STEP = {
  $type: 'modelPickleScan',
  output: {
    status: 'skippedSafetensors',
    skipped: true,
    globalImports: [],
    dangerousImports: [],
    dangerousImportsFound: false,
  },
};
const CLEARABLE = { steps: [CLAM_STEP, PICKLE_STEP] };
// Unverified, so a candidate, but not cleared: an encrypted file is not settled by its pickle scan.
const ENCRYPTED = {
  steps: [{ ...CLAM_STEP, output: { status: 'encrypted', infected: false } }, PICKLE_STEP],
};

async function insert(id: number, raw: unknown = CLEARABLE, virus = 'Pending') {
  await pg.query(
    `INSERT INTO "ModelFile" (id, "modelVersionId", "virusScanResult", "rawScanResult")
     VALUES ($1, $2, $3::"ScanResultCode", $4::jsonb)`,
    [id, id * 10, virus, JSON.stringify(raw)]
  );
}
const verdicts = async () =>
  (
    await pg.query<{ id: number; virusScanResult: string }>(
      'SELECT id, "virusScanResult" FROM "ModelFile" ORDER BY id'
    )
  ).rows.map((row) => [row.id, row.virusScanResult]);

/** The guarded write applyScanOutcome makes for a size-limited file. */
const apply = async ({ id }: { id: number }) => {
  await pg.query(
    `UPDATE "ModelFile" SET "virusScanResult" = 'Success'
     WHERE id = $1 AND "virusScanResult" = 'Pending' AND "pickleScanResult" = 'Success'`,
    [id]
  );
};
const parse = (input: unknown) => clearSizeLimitedVirusScansSchema.parse(input);
const run = (input: unknown, deps: { apply?: typeof apply } = {}) =>
  clearSizeLimitedVirusScans(parse(input), { db, apply, ...deps });

describe('clearSizeLimitedVirusScansSchema', () => {
  it('requires one to 50 file ids', () => {
    expect(clearSizeLimitedVirusScansSchema.safeParse({}).success).toBe(false);
    expect(clearSizeLimitedVirusScansSchema.safeParse({ fileIds: [] }).success).toBe(false);
    const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    expect(clearSizeLimitedVirusScansSchema.safeParse({ fileIds: ids(50) }).success).toBe(true);
    expect(clearSizeLimitedVirusScansSchema.safeParse({ fileIds: ids(51) }).success).toBe(false);
  });

  it('is a dry run unless told otherwise, and a write needs maxCleared', () => {
    expect(parse({ fileIds: [1, 1] })).toEqual({ fileIds: [1], dryRun: true });
    expect(
      clearSizeLimitedVirusScansSchema.safeParse({ fileIds: [1], dryRun: false }).success
    ).toBe(false);
    expect(parse({ fileIds: [1], dryRun: false, maxCleared: 50 })).toEqual({
      fileIds: [1],
      dryRun: false,
      maxCleared: 50,
    });
    expect(
      clearSizeLimitedVirusScansSchema.safeParse({ fileIds: [1], dryRun: false, maxCleared: 51 })
        .success
    ).toBe(false);
  });
});

describe('clearSizeLimitedVirusScans', () => {
  it('refuses an empty list rather than selecting every candidate', async () => {
    await insert(1);

    await expect(clearSizeLimitedVirusScans({ fileIds: [], dryRun: true }, { db })).rejects.toThrow(
      'fileIds is required'
    );
  });

  it('reports without writing on a dry run', async () => {
    await insert(1);
    await insert(2, ENCRYPTED);

    const result = await run({ fileIds: [1, 2, 3] });

    expect(result).toMatchObject({
      dryRun: true,
      candidates: [1, 2],
      clearable: [{ id: 1, modelVersionId: 10 }],
      notClearable: [2, 3],
      cleared: [],
    });
    expect(await verdicts()).toEqual([
      [1, 'Pending'],
      [2, 'Pending'],
    ]);
  });

  it('writes nothing when any named file is not clearable', async () => {
    await insert(1);
    await insert(2, CLEARABLE, 'Success');

    const result = await run({ fileIds: [1, 2], dryRun: false, maxCleared: 30 });

    expect(result.refused).toEqual({
      stop: 'notClearable',
      clearable: 1,
      notClearable: 1,
      maxCleared: 30,
    });
    expect(result.notClearable).toEqual([2]);
    expect(result).toMatchObject({ cleared: [], notAttempted: [1] });
    expect(await verdicts()).toEqual([
      [1, 'Pending'],
      [2, 'Success'],
    ]);
  });

  it('writes nothing when more files are clearable than maxCleared', async () => {
    await insert(1);
    await insert(2);

    const result = await run({ fileIds: [1, 2], dryRun: false, maxCleared: 1 });

    expect(result.refused).toEqual({
      stop: 'overCap',
      clearable: 2,
      notClearable: 0,
      maxCleared: 1,
    });
    expect(result).toMatchObject({ cleared: [], notAttempted: [1, 2] });
    expect(await verdicts()).toEqual([
      [1, 'Pending'],
      [2, 'Pending'],
    ]);
  });

  it('clears every named file', async () => {
    await insert(1);
    await insert(2);

    const result = await run({ fileIds: [1, 2], dryRun: false, maxCleared: 2 });

    expect(result).toMatchObject({ cleared: [1, 2], failed: [], notAttempted: [] });
    expect(result.refused).toBeUndefined();
    expect(await verdicts()).toEqual([
      [1, 'Success'],
      [2, 'Success'],
    ]);
  });

  it('stops at the first file whose write leaves it unchanged', async () => {
    await insert(1);
    await insert(2);
    await insert(3);

    // applyScanOutcome's guarded write matches no row when the verdicts moved since its own read.
    const result = await run(
      { fileIds: [1, 2, 3], dryRun: false, maxCleared: 3 },
      { apply: async (file) => (file.id === 2 ? undefined : apply(file)) }
    );

    expect(result).toMatchObject({
      cleared: [1],
      failed: [{ id: 2, reason: 'virusScanResult is Pending after the write' }],
      notAttempted: [3],
    });
    expect(await verdicts()).toEqual([
      [1, 'Success'],
      [2, 'Pending'],
      [3, 'Pending'],
    ]);
  });

  it('says when a write that threw had already landed', async () => {
    await insert(1);
    await insert(2);

    const result = await run(
      { fileIds: [1, 2], dryRun: false, maxCleared: 2 },
      {
        apply: async (file) => {
          await apply(file);
          throw new Error('cache refresh failed');
        },
      }
    );

    expect(result).toMatchObject({
      cleared: [],
      failed: [{ id: 1, reason: 'cache refresh failed (virusScanResult is Success)' }],
      notAttempted: [2],
    });
  });

  it('stops at the first write that throws', async () => {
    await insert(1);
    await insert(2);
    await insert(3);

    const result = await run(
      { fileIds: [1, 2, 3], dryRun: false, maxCleared: 3 },
      {
        apply: async (file) => {
          if (file.id === 2) throw new Error('write failed');
          await apply(file);
        },
      }
    );

    expect(result).toMatchObject({
      cleared: [1],
      failed: [{ id: 2, reason: 'write failed (virusScanResult is Pending)' }],
      notAttempted: [3],
    });
    expect(await verdicts()).toEqual([
      [1, 'Success'],
      [2, 'Pending'],
      [3, 'Pending'],
    ]);
  });

  it('leaves a file whose scan was reset after the batch read', async () => {
    await insert(1);
    await insert(2);

    const result = await run(
      { fileIds: [1, 2], dryRun: false, maxCleared: 2 },
      {
        apply: async (file) => {
          await apply(file);
          // A rescan lands on file 2 while file 1 is being written.
          if (file.id === 1)
            await pg.query(`UPDATE "ModelFile" SET "rawScanResult" = NULL WHERE id = 2`);
        },
      }
    );

    expect(result).toMatchObject({
      cleared: [1],
      failed: [{ id: 2, reason: 'no longer clearable (virusScanResult is Pending)' }],
    });
    expect(await verdicts()).toEqual([
      [1, 'Success'],
      [2, 'Pending'],
    ]);
  });
});
