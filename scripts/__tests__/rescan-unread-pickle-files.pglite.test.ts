import { afterAll, beforeAll, expect, it } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { includeZipOption } from '../oneoffs/rescan-unread-pickle-files.lib';
import { selectPage } from '../oneoffs/rescan-unread-pickle-files.queries';

const clean = (count: number) =>
  JSON.stringify({
    steps: [{}, { $type: 'modelPickleScan', output: { status: 'clean', scannedFileCount: count } }],
  });
const status = (s: string) =>
  JSON.stringify({ steps: [{}, { $type: 'modelPickleScan', output: { status: s } }] });

const SCHEMA = `
  CREATE TABLE "Model" (id int PRIMARY KEY, type text);
  CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "baseModel" text, "modelId" int);
  CREATE TABLE "ModelFile" (
    id int PRIMARY KEY, name text, type text, url text, "sizeKB" float8, "modelVersionId" int,
    "pickleScanResult" text, "rawScanResult" jsonb, metadata jsonb, exists boolean,
    "scanRequestedAt" timestamp(3)
  );
  INSERT INTO "Model" VALUES (1, 'LORA');
  INSERT INTO "ModelVersion" VALUES (10, 'SD 1.5', 1);
  INSERT INTO "ModelFile" VALUES
    (1, 'a.zip', 'Model', 'u', 1, 10, 'Success', '${clean(0)}', null, null, null),
    (2, 'b.pt', 'Model', 'u', 1, 10, 'Success', '${clean(0)}', null, null, null),
    (3, 'c.zip', 'Model', 'u', 1, 10, 'Success', '${status('parseError')}', null, null, null),
    (4, 'd.pt', 'Model', 'u', 1, 10, 'Success', '${clean(3)}', null, null, null),
    (5, 'e.ckpt', 'Model', 'u', 1, 10, 'Success', '{"picklescanOutput": "Scanned files: 0"}',
      '{"format": "PickleTensor"}', null, null),
    (6, 'f.safetensors', 'Model', 'u', 1, 10, 'Success', '${status(
      'skippedSafetensors'
    )}', null, null, null);
`;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

const LIST = [1, 2, 3, 4, 5, 6];
const select = async (args: string[], fileIds?: number[]) =>
  (
    await selectPage(h.prisma, {
      afterId: 0,
      fileTypes: ['Model'],
      fileIds,
      inFlightSince: new Date(),
      includeZip: includeZipOption(args, fileIds),
      page: 100,
    })
  ).map((r) => r.id);

// A run's arguments without --include-zip select what they did before the option existed.
const EXECUTE_RUN = [
  '--files=list.json',
  '--hold=hold.json',
  '--ledger=ledger.jsonl',
  '--execute',
  '--target=production',
  '--limit=500',
];

it('leaves out a clean zip without --include-zip, with or without an id list', async () => {
  expect(await select(EXECUTE_RUN, LIST)).toEqual([2, 3, 5]);
  expect(await select([])).toEqual([2, 3, 5]);
});

it('adds a clean zip only with --include-zip and an id list', async () => {
  expect(await select([...EXECUTE_RUN, '--include-zip'], LIST)).toEqual([1, 2, 3, 5]);
  await expect(select(['--include-zip'])).rejects.toThrow('--include-zip needs');
});
