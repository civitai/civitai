import { beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteKysely } from './abuse-detection-pglite.harness';

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));
vi.mock('../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));

const { getVersions } = await import('../model-lookup.service');

const FILES = [
  {
    version: 1,
    type: 'Training Data',
    pickle: 'Pending',
    virus: 'Success',
    unscanned: 0,
    danger: 0,
  },
  {
    version: 2,
    type: 'Training Data',
    pickle: 'Pending',
    virus: 'Pending',
    unscanned: 1,
    danger: 0,
  },
  { version: 3, type: 'Training Data', pickle: 'Error', virus: 'Success', unscanned: 1, danger: 0 },
  {
    version: 4,
    type: 'Training Data',
    pickle: 'Danger',
    virus: 'Success',
    unscanned: 0,
    danger: 1,
  },
  { version: 5, type: 'Model', pickle: 'Pending', virus: 'Success', unscanned: 1, danger: 0 },
  { version: 6, type: 'Model', pickle: 'Success', virus: 'Success', unscanned: 0, danger: 0 },
];

beforeEach(async () => {
  const pg = await freshPglite();
  await pg.exec(`
    CREATE TYPE "ScanResultCode" AS ENUM ('Pending', 'Success', 'Danger', 'Error');
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "modelId" int, index int, name text, "baseModel" text, "baseModelType" text,
      status text, availability text, "nsfwLevel" int, "createdAt" timestamp, "publishedAt" timestamp,
      "trainingStatus" text, "usageControl" text, "earlyAccessTimeFrame" int, "requireAuth" boolean,
      "generatorLoaded" boolean, flags int, "uploadType" text, meta jsonb
    );
    CREATE TABLE "ModelFile" (
      id serial PRIMARY KEY, "modelVersionId" int, type text NOT NULL, "replacedAt" timestamp,
      "pickleScanResult" "ScanResultCode" NOT NULL, "virusScanResult" "ScanResultCode" NOT NULL
    );
    CREATE TABLE "Post" (id int, "modelVersionId" int);
    CREATE TABLE "Image" (id int, "postId" int);
    CREATE TABLE "ImageResourceNew" ("imageId" int, "modelVersionId" int);
  `);
  for (const f of FILES) {
    await pg.query(`INSERT INTO "ModelVersion" (id, "modelId", index) VALUES ($1, 9, $1)`, [
      f.version,
    ]);
    await pg.query(
      `INSERT INTO "ModelFile" ("modelVersionId", type, "pickleScanResult", "virusScanResult") VALUES ($1, $2, $3, $4)`,
      [f.version, f.type, f.pickle, f.virus]
    );
  }
  dbHandle.current = pgliteKysely(pg);
});

describe('getVersions file counts', () => {
  it('counts unscanned and dangerous files by type and scan results', async () => {
    const rows = await getVersions(9);
    expect(
      rows.map((r) => ({
        version: r.id,
        unscanned: r.unscannedFileCount,
        danger: r.dangerFileCount,
      }))
    ).toEqual(FILES.map(({ version, unscanned, danger }) => ({ version, unscanned, danger })));
  });
});
