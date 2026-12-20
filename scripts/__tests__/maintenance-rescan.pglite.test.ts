import { afterAll, beforeAll, expect, it } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { parseHold, withoutHeldFiles } from '../oneoffs/maintenance-rescan.lib';
import {
  countHeldVersionFiles,
  selectRunFiles,
  unmatchedHoldIds,
} from '../oneoffs/maintenance-rescan.queries';

// Version 10 is held; file 2 is held by id; file 3 is the control.
const SCHEMA = `
  CREATE TABLE "Model" (id int PRIMARY KEY, type text, status text);
  CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int, "baseModel" text, status text);
  CREATE TABLE "ModelFile" (id int PRIMARY KEY, type text, url text, exists boolean, "modelVersionId" int);
  INSERT INTO "Model" VALUES (1, 'LORA', 'Published');
  INSERT INTO "ModelVersion" VALUES (10, 1, 'SDXL 1.0', 'Published'), (20, 1, 'SDXL 1.0', 'Published');
  INSERT INTO "ModelFile" VALUES
    (1, 'Model', 'u1', true, 10), (2, 'Model', 'u2', true, 20), (3, 'Model', 'u3', true, 20);
`;
const FILES = [1, 2, 3];

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

it('rescans only the control: the held version drops in SQL, the held file in JS', async () => {
  const hold = parseHold('{"versionIds": [10], "fileIds": [2]}');
  const rows = await selectRunFiles(h.prisma, FILES, hold.versionIds);
  const { kept } = withoutHeldFiles(
    rows.map((row) => ({ fileId: row.id })),
    hold
  );

  expect(kept).toEqual([{ fileId: 3 }]);
  expect(await countHeldVersionFiles(h.prisma, FILES, hold.versionIds)).toBe(1);
});

it('holds nothing when no version is held', async () => {
  const rows = await selectRunFiles(h.prisma, FILES, []);
  expect(rows.map((row) => row.id).sort()).toEqual(FILES);
});

// `<> ALL` with a NULL element is never true, so one NULL would silently drop every file.
it('refuses a hold with a NULL or non-positive id before it can reach the query', () => {
  expect(() => parseHold('{"versionIds": [null], "fileIds": []}')).toThrow('versionIds');
  expect(() => parseHold('{"versionIds": [0], "fileIds": []}')).toThrow('versionIds');
  expect(() => parseHold('{"versionIds": [], "fileIds": [-1]}')).toThrow('fileIds');
});

it('names a held id with no row in its table, such as a file id listed as a version', async () => {
  const hold = parseHold('{"versionIds": [10, 3], "fileIds": [2, 20]}');
  expect(await unmatchedHoldIds(h.prisma, hold)).toEqual({ versionIds: [3], fileIds: [20] });
  expect(await unmatchedHoldIds(h.prisma, parseHold('{"versionIds": [], "fileIds": []}'))).toEqual({
    versionIds: [],
    fileIds: [],
  });
});
