import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { unverifiedVirusScanCandidates } from '@civitai/db-queries/model-file-scan';
import { pgliteKysely } from '~/__tests__/pglite-kysely';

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

// The stored steps of a 6.6 GB .safetensors file (ModelFile 3427473), as Spine wrote them.
const CLAM_STEP = {
  name: 'clamScan',
  $type: 'modelClamScan',
  status: 'succeeded',
  output: {
    status: 'limitsExceeded',
    infected: false,
    output:
      '/scratch/resources/urn:air:sdxl:checkpoint:civitai:1673823@3511803+3427473.safetensors: Heuristics.Limits.Exceeded.MaxFileSize FOUND\n----------- SCAN SUMMARY -----------\nKnown viruses: 3628211\nEngine version: 1.4.6\nScanned directories: 0\nScanned files: 1\nInfected files: 1\nData scanned: 0.00 MB\nData read: 6616.63 MB (ratio 0.00:1)\nTime: 15.351 sec ...',
  },
};
const PICKLE_STEP = {
  name: 'pickleScan',
  $type: 'modelPickleScan',
  status: 'succeeded',
  output: {
    output: 'safetensors-magic',
    status: 'skippedSafetensors',
    skipped: true,
    skipReason: 'safetensors-magic',
    globalImports: [],
    dangerousImports: [],
    dangerousImportsFound: false,
  },
};
const stored = (...steps: unknown[]) => ({ source: 'orchestrator', workflowId: 'wf', steps });

async function insert(
  id: number,
  row: { type?: string; virus?: string; pickle?: string; raw?: unknown } = {}
) {
  await pg.query(
    `INSERT INTO "ModelFile" (id, "modelVersionId", type, "virusScanResult", "pickleScanResult", "rawScanResult")
     VALUES ($1, $2, $3, $4::"ScanResultCode", $5::"ScanResultCode", $6::jsonb)`,
    [
      id,
      id * 10,
      row.type ?? 'Model',
      row.virus ?? 'Pending',
      row.pickle ?? 'Success',
      JSON.stringify(row.raw === undefined ? stored(CLAM_STEP, PICKLE_STEP) : row.raw),
    ]
  );
}

describe('unverifiedVirusScanCandidates', () => {
  it('selects a Pending model file whose stored virus scan came back over the limit', async () => {
    await insert(3427473);
    await insert(2, { raw: stored({ ...CLAM_STEP, output: { status: 'encrypted' } }) });
    await insert(3, { type: 'Training Data' });
    await insert(4, { virus: 'Success' });
    await insert(5, { pickle: 'Danger' });
    await insert(6, { raw: stored({ ...CLAM_STEP, output: { status: 'clean' } }, PICKLE_STEP) });
    // The step type lives under "$type"; a step keyed "type" is not a clam step.
    const { $type: _, ...untyped } = CLAM_STEP;
    await insert(7, { raw: stored({ ...untyped, type: 'modelClamScan' }, PICKLE_STEP) });
    await insert(8, { raw: { steps: 'not an array' } });

    const rows = await unverifiedVirusScanCandidates(db);

    expect(rows.map((row) => row.id)).toEqual([2, 3427473]);
    expect(rows[1]).toMatchObject({
      modelVersionId: 34274730,
      rawScanResult: { steps: [CLAM_STEP, PICKLE_STEP] },
    });
  });

  it('narrows to the asked files', async () => {
    await insert(1);
    await insert(2);

    const rows = await unverifiedVirusScanCandidates(db, { fileIds: [2] });

    expect(rows.map((row) => row.id)).toEqual([2]);
  });
});
