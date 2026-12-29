import { afterAll, beforeAll, expect, it } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  includeZipOption,
  outcomeOf,
  planRun,
  tally,
  zipsByPriorResult,
} from '../oneoffs/rescan-unread-pickle-files.lib';
import { readStates, selectPage } from '../oneoffs/rescan-unread-pickle-files.queries';

const clean = (count: number) =>
  JSON.stringify({
    steps: [{}, { $type: 'modelPickleScan', output: { status: 'clean', scannedFileCount: count } }],
  });
const status = (s: string) =>
  JSON.stringify({ steps: [{}, { $type: 'modelPickleScan', output: { status: s } }] });
/** Read files, with the count only in the summary text. */
const SUMMARY_ONLY = JSON.stringify({
  steps: [
    {},
    { $type: 'modelPickleScan', output: { status: 'clean', output: 'Scanned files: 3' } },
  ],
});

const SCHEMA = `
  CREATE TABLE "Model" (id int PRIMARY KEY, type text);
  CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "baseModel" text, "modelId" int);
  CREATE TABLE "ModelFile" (
    id int PRIMARY KEY, name text, type text, url text, "sizeKB" float8, "modelVersionId" int,
    "pickleScanResult" text, "rawScanResult" jsonb, metadata jsonb, exists boolean,
    "scanRequestedAt" timestamp(3), "virusScanResult" text DEFAULT 'Success'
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
    )}', null, null, null),
    (7, 'g.zip', 'Model', 'u', 1, 10, 'Success', '${status('skippedUnknown')}', null, null, null),
    (8, 'h.zip', 'Model', 'u', 1, 10, 'Success', '{"picklescanOutput": "Scanned files: 0"}',
      null, null, null),
    (9, 'i.ZIP', 'Archive', 'u', 1, 10, 'Success', '{"picklescanOutput": "Scanned files: 0"}',
      '{"format": "Other"}', null, null),
    (10, 'j.zip', 'Archive', 'u', 1, 10, 'Success', '${clean(0)}', null, null, null),
    (11, 'k.rar', 'Archive', 'u', 1, 10, 'Success', '${clean(0)}', null, null, null),
    (12, 'l.zip', 'Training Data', 'u', 1, 10, 'Success', '${clean(0)}', null, null, null),
    (13, 'm.pt', 'Model', 'u', 1, 10, 'Success', '${SUMMARY_ONLY}', null, null, null);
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

// Representative of the zip run's flags, not the approved command (that is pinned at approval).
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
  expect(await select([])).toEqual([2, 3, 5, 7, 8]);
});

it('adds a clean zip only with --include-zip and an id list', async () => {
  expect(await select([...EXECUTE_RUN, '--include-zip'], LIST)).toEqual([1, 2, 3, 5]);
  await expect(select(['--include-zip'])).rejects.toThrow('--include-zip needs');
});

it('takes Archive files only with --include-zip, and only those named .zip', async () => {
  const list = [2, 9, 10, 11, 12];
  expect(await select(['--files=list.json', '--include-zip'], list)).toEqual([2, 9, 10]);
  expect(await select(['--files=list.json'], list)).toEqual([2]);
});

it('groups the zips it takes by the result they are rescanned over', async () => {
  const fileIds = [1, 2, 3, 7, 8];
  const selected = await selectPage(h.prisma, {
    afterId: 0,
    fileTypes: ['Model'],
    fileIds,
    inFlightSince: new Date(),
    includeZip: true,
    page: 100,
  });
  const { pending } = planRun({ selected, ledger: new Map(), limit: 100, includeZip: true });
  expect(zipsByPriorResult(pending)).toEqual({
    clean: [1],
    parseError: [3],
    skipped: [7],
    scanned0: [8],
  });
});

it('counts a rescanned zip the scanner skipped or read 0 files of as unread, not clean', async () => {
  const now = await readStates(h.prisma, [1, 4, 6, 7, 10, 13]);
  const outcomes = [...now].map(([id, state]) => {
    const entry = { at: '2026-01-01T00:00:00.000Z', before: { ...state, raw: 'before' } };
    return [id, outcomeOf(entry, state, 0, 1)] as const;
  });
  expect(Object.fromEntries(outcomes)).toEqual({
    1: 'unread',
    4: 'clean',
    6: 'clean',
    7: 'unread',
    10: 'unread',
    13: 'clean',
  });
  expect(tally(outcomes.map(([, o]) => o))).toMatchObject({ clean: 3, unread: 3, failures: 0 });
});
