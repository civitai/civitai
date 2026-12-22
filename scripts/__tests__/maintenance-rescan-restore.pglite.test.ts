import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  laterScanWarning,
  readSnapshot,
  restoreFingerprint,
  restoreRefusal,
  type SavedRow,
} from '../oneoffs/maintenance-rescan-restore.lib';
import { readCurrent, restoreFile } from '../oneoffs/maintenance-rescan-restore.queries';

const SCHEMA = `
  CREATE TYPE "ScanResultCode" AS ENUM ('Pending', 'Success', 'Danger', 'Error');
  CREATE TYPE "ModelHashType" AS ENUM ('AutoV1', 'AutoV2', 'AutoV3', 'SHA256', 'CRC32', 'BLAKE3');
  CREATE TABLE "ModelFile" (
    id int PRIMARY KEY, url text, "modelVersionId" int,
    "virusScanResult" "ScanResultCode", "virusScanMessage" text,
    "pickleScanResult" "ScanResultCode", "pickleScanMessage" text,
    "scannedAt" timestamp(3), "scanRequestedAt" timestamp(3),
    "headerData" jsonb, "rawScanResult" jsonb);
  CREATE TABLE "ModelFileHash" (
    "fileId" int, type "ModelHashType", hash text, "createdAt" timestamp DEFAULT now(),
    PRIMARY KEY ("fileId", type));
`;

// The state before the rescan, as the snapshot holds it.
const SAVED: SavedRow = {
  id: 1,
  url: 'u1',
  virusScanResult: 'Success',
  virusScanMessage: null,
  pickleScanResult: 'Success',
  pickleScanMessage: 'ok',
  scannedAt: '2026-01-02T03:04:05.678Z',
  scanRequestedAt: '2026-01-02T03:00:00.000Z',
  headerData: { b: 1, a: [2] },
  rawScanResult: null,
  hashes: [
    { type: 'SHA256', hash: 'aa' },
    { type: 'AutoV2', hash: 'bb' },
  ],
};

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});
// What the rescan wrote: an Error verdict, new hashes, a later scannedAt.
beforeEach(async () => {
  await h.pg.exec(`
    DELETE FROM "ModelFileHash"; DELETE FROM "ModelFile";
    INSERT INTO "ModelFile" VALUES (1, 'u1', 10, 'Error', 'bad', 'Danger', null,
      '2026-12-21 05:00:00', '2026-12-21 04:00:00', '{"c": 3}', '{"raw": true}');
    INSERT INTO "ModelFileHash" ("fileId", type, hash) VALUES (1, 'SHA256', 'cc'), (1, 'CRC32', 'dd');
  `);
});

const current = async () => (await readCurrent(h.prisma, [1]))[0];

it('puts the saved verdicts, scan fields and hashes back, and hands over the row it replaced', async () => {
  const before = await current();
  const kept: unknown[] = [];

  const outcome = await restoreFile(h.prisma, SAVED, restoreFingerprint(before, SAVED), (row) =>
    kept.push(row)
  );

  expect(outcome).toEqual({ restored: before });
  expect(kept).toEqual([before]);
  const after = await current();
  expect(after).toMatchObject({
    virusScanResult: 'Success',
    virusScanMessage: null,
    pickleScanResult: 'Success',
    pickleScanMessage: 'ok',
    scannedAt: '2026-01-02T03:04:05.678Z',
    // A request stamp, not a result: left as the rescan set it.
    scanRequestedAt: '2026-12-21T04:00:00.000Z',
    headerData: { a: [2], b: 1 },
    rawScanResult: null,
  });
  expect(after.hashes.map((x) => `${x.type}=${x.hash}`).sort()).toEqual(['AutoV2=bb', 'SHA256=aa']);
});

it('refuses, writing nothing, a file whose fields changed after the dry run read them', async () => {
  const fingerprint = restoreFingerprint(await current(), SAVED);
  await h.pg.exec(`UPDATE "ModelFile" SET "virusScanResult" = 'Success' WHERE id = 1`);
  const changed = await current();
  const kept: unknown[] = [];

  const outcome = await restoreFile(h.prisma, SAVED, fingerprint, (row) => kept.push(row));

  expect(outcome).toEqual({ refused: 'the row or the saved line changed since the dry run' });
  expect(kept).toEqual([]);
  expect(await current()).toEqual(changed);
});

it('refuses a file whose url changed since the snapshot', async () => {
  const before = await current();
  const outcome = await restoreFile(
    h.prisma,
    { ...SAVED, url: 'u0' },
    restoreFingerprint(before, SAVED),
    () => undefined
  );
  expect(outcome).toEqual({ refused: 'url changed since the snapshot' });
  expect(await current()).toEqual(before);
});

it("reads each file's first line with a row, never a submittedAt line or a later row", () => {
  const text = [
    JSON.stringify({ fileId: 1, at: 't1', row: SAVED }),
    JSON.stringify({ fileId: 1, submittedAt: 't2' }),
    JSON.stringify({ fileId: 1, at: 't3', row: { ...SAVED, pickleScanMessage: 'later' } }),
    JSON.stringify({ fileId: 2, submittedAt: 't4' }),
  ].join('\n');
  const first = readSnapshot(text);
  expect(first.get(1)?.at).toBe('t1');
  expect(first.has(2)).toBe(false);
});

it('writes nothing when keeping the replaced row fails', async () => {
  const before = await current();
  const restoring = restoreFile(h.prisma, SAVED, restoreFingerprint(before, SAVED), () => {
    throw new Error('disk full');
  });

  await expect(restoring).rejects.toThrow('disk full');
  expect(await current()).toEqual(before);
});

it('restores with a no-result override only when the dry run fingerprinted it', async () => {
  const before = await current();
  const plain = restoreFingerprint(before, SAVED);
  const withOverride = restoreFingerprint(before, SAVED, true);
  expect(withOverride).not.toBe(plain);

  const added = await restoreFile(h.prisma, SAVED, plain, () => undefined, true);
  expect(added).toEqual({ refused: 'the row or the saved line changed since the dry run' });
  const dropped = await restoreFile(h.prisma, SAVED, withOverride, () => undefined);
  expect(dropped).toEqual(added);
  expect(await current()).toEqual(before);

  expect(await restoreFile(h.prisma, SAVED, withOverride, () => undefined, true)).toEqual({
    restored: before,
  });
});

it('fingerprints a zone-less export time as UTC, and changes when only a hash changes', () => {
  const exported = { ...SAVED, scannedAt: '2026-01-02T03:04:05.678' };
  // A process zone other than UTC, so a zone-less time read as local would differ.
  const tz = process.env.TZ;
  process.env.TZ = 'America/Denver';
  try {
    expect(restoreFingerprint(SAVED, exported)).toBe(restoreFingerprint(SAVED, SAVED));
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
  const rehashed = { ...SAVED, hashes: [{ type: 'SHA256', hash: 'ff' }, SAVED.hashes[1]] };
  expect(restoreFingerprint(rehashed, SAVED)).not.toBe(restoreFingerprint(SAVED, SAVED));
});

it('refuses when the line to write back is not the one the dry run showed', async () => {
  const before = await current();
  const fingerprint = restoreFingerprint(before, SAVED);
  const other = { ...SAVED, virusScanResult: 'Danger' };

  const outcome = await restoreFile(h.prisma, other, fingerprint, () => undefined);

  expect(outcome).toEqual({ refused: 'the row or the saved line changed since the dry run' });
  expect(await current()).toEqual(before);
});

it('refuses a saved row missing a column, which would otherwise be written as NULL', () => {
  const { headerData: _, ...withoutHeader } = SAVED;
  const line = { fileId: 1, at: 't', row: withoutHeader as SavedRow };
  expect(restoreRefusal(line, SAVED)).toBe(
    "the snapshot row's headerData is missing or not the stored type"
  );
  const stringHeader = { ...line, row: { ...SAVED, headerData: '{"b":1}' } };
  expect(restoreRefusal(stringHeader, SAVED)).toMatch(/headerData/);
  expect(restoreRefusal({ ...line, row: SAVED }, SAVED)).toBeUndefined();
});

it('refuses a hand-exported row with an unparseable time instead of stopping the run', () => {
  const line = (row: object) => ({ fileId: 1, at: 't', row: { ...SAVED, ...row } as SavedRow });
  expect(restoreRefusal(line({ scannedAt: 'yesterday' }), SAVED)).toMatch(/scannedAt/);
  expect(restoreRefusal(line({ scanRequestedAt: 'n/a' }), SAVED)).toMatch(/scanRequestedAt/);
  const { scanRequestedAt: _, ...noRequested } = SAVED;
  expect(restoreRefusal(line({}), SAVED)).toBeUndefined();
  expect(() => restoreFingerprint(SAVED, noRequested as SavedRow)).not.toThrow();
});

it('refuses a saved row with an unknown or repeated hash type', () => {
  const line = (hashes: SavedRow['hashes']) => ({ fileId: 1, at: 't', row: { ...SAVED, hashes } });
  expect(restoreRefusal(line([{ type: 'MD5', hash: 'aa' }]), SAVED)).toMatch(/hashes/);
  const twice = [SAVED.hashes[0], { ...SAVED.hashes[0], hash: 'ff' }];
  expect(restoreRefusal(line(twice), SAVED)).toMatch(/hashes/);
});

it('warns of a scan after the recorded result, and of a file with no result time', () => {
  const recorded = new Date('2026-12-21T05:00:00Z');
  expect(laterScanWarning('2026-12-21T05:00:30.000Z', recorded)).toBeUndefined();
  expect(laterScanWarning('2026-12-21T06:00:00.000Z', recorded)).toMatch(/scanned again/);
  expect(laterScanWarning(null, null)).toMatch(/no recorded result time/);
});
