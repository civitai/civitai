import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockDeleteObj } = vi.hoisted(() => ({ mockDeleteObj: vi.fn() }));
vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  deleteModelFileObject: mockDeleteObj,
}));

import { listModelWithDetailsFiles } from '@civitai/db-queries/hot-reads';
import { listDownloadFiles } from '@civitai/db-queries/hot-reads-6';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { getMyTrainingModelsHandler } from '~/server/controllers/model.controller';
import { getLinkedFileData } from '~/server/services/linked-file-data.service';
import { createModelVersionPostFromTraining } from '~/server/services/model-version.service';
import { assertNoFailedScanFiles } from '~/server/utils/failed-scan';
import { buildDeletedFilesQuery, processDeletedFiles } from '~/server/jobs/purge-replaced-files';
import {
  deleteFile,
  fetchModelFilesForCache,
  getRecentTrainingData,
} from '~/server/services/model-file.service';

// Run against Postgres so a dropped `deletedAt` filter or a widened purge predicate fails here.

const SCHEMA = `
  CREATE TYPE "ModelStatus" AS ENUM ('Draft', 'Training', 'Published', 'Deleted');
  CREATE TABLE "Model" (
    id int PRIMARY KEY, "userId" int, status "ModelStatus", "deletedAt" timestamp(3), name text,
    mode text
  );
  CREATE TYPE "ModelUploadType" AS ENUM ('Created', 'Trained');
  CREATE TYPE "ScanResultCode" AS ENUM ('Pending', 'Success', 'Danger', 'Error');
  CREATE TABLE "ModelVersion" (
    id int PRIMARY KEY, "modelId" int, "trainingStatus" text, "uploadType" "ModelUploadType",
    name text, "trainingDetails" jsonb, status "ModelStatus" DEFAULT 'Draft',
    "trainedWords" text[] DEFAULT '{}', "createdAt" timestamp(3) DEFAULT now(),
    "updatedAt" timestamp(3) DEFAULT now(), flags int NOT NULL DEFAULT 0
  );
  CREATE TABLE "ModelFile" (
    id int PRIMARY KEY, "modelVersionId" int, url text, name text, "overrideName" text, type text,
    metadata jsonb, "sizeKB" float8 DEFAULT 1, visibility text DEFAULT 'Public',
    "dataPurged" bool DEFAULT false, "replacedAt" timestamp(3), "deletedAt" timestamp(3),
    "pickleScanResult" "ScanResultCode" DEFAULT 'Success', "pickleScanMessage" text,
    "virusScanResult" "ScanResultCode" DEFAULT 'Success', "virusScanMessage" text, "scannedAt" timestamp(3),
    "createdAt" timestamp(3) DEFAULT now()
  );
  CREATE TABLE "ModelFileHash" ("fileId" int, type text, hash text);
  CREATE TABLE "CsamReport" (
    id serial PRIMARY KEY, "reportSentAt" timestamp(3), "archivedAt" timestamp(3), details jsonb
  );
  INSERT INTO "Model" (id, "userId", status, name) VALUES (1, 100, 'Published', 'm');
  INSERT INTO "ModelVersion" (id, "modelId", "trainingStatus", "uploadType", name)
    VALUES (10, 1, 'Approved', 'Trained', 'v');
`;

const OWNER = 100;
let h: Awaited<ReturnType<typeof startPglitePrisma>>;
const kysely = pgliteKysely(() => h.pg);

const seed = (id: number, extra = '') =>
  h.pg.exec(
    `INSERT INTO "ModelFile" (id, "modelVersionId", url, name, type${extra ? ', "deletedAt"' : ''})
     VALUES (${id}, 10, 'https://files/${id}.zip', 'f${id}.zip', 'Training Data'${
      extra ? `, ${extra}` : ''
    })`
  );
const row = async (id: number) =>
  (
    await h.pg.query<{ deletedAt: Date | null; visibility: string }>(
      'SELECT "deletedAt", visibility FROM "ModelFile" WHERE id = $1',
      [id]
    )
  ).rows[0];

// The storage resolver is not configured under test, so each deregister call logs this skip.
const deregistered = () =>
  loggingMock.logToAxiom.mock.calls
    .map(([entry]) => entry as { name?: string; key?: string })
    .filter((e) => e.name === 'deregister-file-locations-skipped' && e.key === 'file').length;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
  const { dbWrite, dbRead } = dbMock;
  dbWrite.modelFile.findFirst.mockImplementation((a) => h.prisma.modelFile.findFirst(a));
  dbRead.modelFile.findMany.mockImplementation((a) => h.prisma.modelFile.findMany(a));
  dbWrite.modelFile.count.mockImplementation((a) => h.prisma.modelFile.count(a));
  dbWrite.modelFile.findMany.mockImplementation((a) => h.prisma.modelFile.findMany(a));
  dbRead.modelVersion.findMany.mockImplementation((a) => h.prisma.modelVersion.findMany(a));
  dbRead.modelVersion.count.mockImplementation((a) => h.prisma.modelVersion.count(a));
  dbRead.modelVersion.groupBy.mockImplementation(((a: never) =>
    h.prisma.modelVersion.groupBy(a)) as never);
  dbWrite.$queryRaw.mockImplementation((...a: Parameters<typeof h.prisma.$queryRaw>) =>
    h.prisma.$queryRaw(...a)
  );
  dbWrite.$executeRaw.mockImplementation((...a: Parameters<typeof h.prisma.$executeRaw>) =>
    h.prisma.$executeRaw(...a)
  );
});
afterAll(() => h.stop());
beforeEach(async () => {
  vi.clearAllMocks();
  mockDeleteObj.mockResolvedValue({ deleted: true });
  await h.pg.exec('DELETE FROM "ModelFile"; DELETE FROM "CsamReport";');
});

describe("an owner's Training Data delete", () => {
  it('stamps deletedAt and keeps the row, its visibility and its object', async () => {
    await seed(1);
    await deleteFile({ id: 1, userId: OWNER });
    const after = await row(1);
    expect(after.deletedAt).toBeInstanceOf(Date);
    expect(after.visibility).toBe('Public');
    expect(mockDeleteObj).not.toHaveBeenCalled();
    expect(deregistered()).toBe(0);
  });

  it('is not found on a second delete, so the clock is not reset', async () => {
    await seed(1, `now() - interval '5 days'`);
    await expect(deleteFile({ id: 1, userId: OWNER })).rejects.toThrow();
    expect((await row(1)).deletedAt!.getTime()).toBeLessThan(Date.now() - 4 * 86400_000);
  });

  it('stays a hard delete for a moderator', async () => {
    await seed(1);
    await deleteFile({ id: 1, userId: 999, isModerator: true });
    expect(await row(1)).toBeUndefined();
    expect(mockDeleteObj).toHaveBeenCalledWith('https://files/1.zip');
  });
});

describe('a deleted file is gone from owner and public reads', () => {
  beforeEach(async () => {
    await seed(1);
    await seed(2, 'now()');
  });

  it('the version file cache', async () => {
    expect((await fetchModelFilesForCache([10])).map((f) => f.id)).toEqual([1]);
  });

  it("the owner's recent training data", async () => {
    const { items } = await getRecentTrainingData({
      userId: OWNER,
      limit: 10,
      labelType: null,
    } as never);
    expect(items.map((f: { id: number }) => f.id)).toEqual([1]);
  });

  it("the owner's training list", async () => {
    const { items } = await getMyTrainingModelsHandler({
      input: {} as never,
      ctx: { user: { id: OWNER }, features: {} } as never,
    });
    expect(items.map((v) => v.files.map((f) => f.id))).toEqual([[1]]);
  });

  it('the download read, by type and by file id', async () => {
    const byType = await listDownloadFiles(kysely, { modelVersionId: 10, notReplaced: true });
    const byId = await listDownloadFiles(kysely, { modelVersionId: 10 });
    expect(byType.map((f) => f.id)).toEqual([1]);
    expect(byId.map((f) => f.id)).toEqual([1]);
  });

  it("a linking version's view of its linked file", async () => {
    const links = [1, 2].map((fileId) => ({ fileId, modelVersionId: 10 }));
    // Version 10 is publicly listable; that check is linked-component-listable.pglite.test.ts'.
    dbMock.dbRead.$queryRaw.mockResolvedValueOnce([{ id: 10 }] as never);
    expect([...(await getLinkedFileData(links, undefined)).keys()]).toEqual([1]);
  });

  it("the publish check's count of files that failed their scan", async () => {
    await h.pg.exec(`UPDATE "ModelFile" SET "virusScanResult" = 'Danger' WHERE id = 2`);
    await expect(assertNoFailedScanFiles({ id: 10 })).resolves.toBeUndefined();
    await h.pg.exec(`UPDATE "ModelFile" SET "virusScanResult" = 'Danger' WHERE id = 1`);
    await expect(assertNoFailedScanFiles({ id: 10 })).rejects.toThrow();
  });

  it('the post made from a training run, which never reaches its sample images', async () => {
    await h.pg.exec(`DELETE FROM "ModelFile" WHERE id = 1`);
    await h.pg.exec(
      `UPDATE "ModelFile" SET metadata = '{"trainingResults": {"epochs": [{"sampleImages": ["https://untrusted.example.test/s.png"]}]}}' WHERE id = 2`
    );
    await createModelVersionPostFromTraining({ modelVersionId: 10, user: { id: OWNER } as never });
    const names = loggingMock.logToAxiom.mock.calls.map(([e]) => (e as { name?: string }).name);
    expect(names).not.toContain('training-sample-skipped');
  });

  it('the model page read', async () => {
    expect((await listModelWithDetailsFiles(kysely, [10])).map((f) => f.id)).toEqual([1]);
  });
});

describe('the purge of deleted files', () => {
  const picked = async () => {
    const q = buildDeletedFilesQuery();
    return (await h.prisma.$queryRawUnsafe<{ id: number }[]>(q.text, ...q.values)).map((r) => r.id);
  };

  it('takes a file deleted 31 days ago, not 29, and never a live one', async () => {
    await seed(1, `now() - interval '31 days'`);
    await seed(2, `now() - interval '29 days'`);
    await seed(3);
    expect(await picked()).toEqual([1]);
  });

  it('keeps a file whose version is on an open report', async () => {
    await seed(1, `now() - interval '31 days'`);
    await h.pg.exec(`INSERT INTO "CsamReport" (details) VALUES ('{"modelVersionIds": [10]}')`);
    expect(await picked()).toEqual([]);
  });

  it('deletes the object, the row and its registry entry', async () => {
    await seed(1, `now() - interval '31 days'`);
    const res = await processDeletedFiles([
      { id: 1, url: 'https://files/1.zip', dataPurged: false },
    ]);
    expect(mockDeleteObj).toHaveBeenCalledWith('https://files/1.zip', 1);
    expect(await row(1)).toBeUndefined();
    expect(deregistered()).toBe(1);
    expect(res).toEqual({ purged: 1, failed: 0, skipped: 0 });
  });

  it('removes the row but keeps an object another file still uses', async () => {
    await seed(1, `now() - interval '31 days'`);
    mockDeleteObj.mockResolvedValueOnce({ deleted: false, reason: 'still-referenced' });
    await processDeletedFiles([{ id: 1, url: 'https://files/1.zip', dataPurged: false }]);
    expect(await row(1)).toBeUndefined();
  });

  it('removes the row on any other skip, so it cannot hold the head of the queue', async () => {
    await seed(1, `now() - interval '31 days'`);
    mockDeleteObj.mockResolvedValueOnce({ deleted: false, reason: 'bucket-not-allowed' });
    const res = await processDeletedFiles([{ id: 1, url: 'u', dataPurged: false }]);
    expect(await row(1)).toBeUndefined();
    expect(res).toMatchObject({ failed: 0, skipped: 1 });
  });

  it('leaves row and object for the next run when the object delete throws', async () => {
    await seed(1, `now() - interval '31 days'`);
    mockDeleteObj.mockRejectedValueOnce(new Error('storage down'));
    const res = await processDeletedFiles([{ id: 1, url: 'u', dataPurged: false }]);
    expect(await row(1)).toBeDefined();
    expect(res).toEqual({ purged: 0, failed: 1, skipped: 0 });
  });

  it('skips the object delete for bytes already purged', async () => {
    await seed(1, `now() - interval '31 days'`);
    await processDeletedFiles([{ id: 1, url: 'u', dataPurged: true }]);
    expect(mockDeleteObj).not.toHaveBeenCalled();
    expect(await row(1)).toBeUndefined();
  });

  it('leaves a row that is no longer deleted', async () => {
    await seed(1);
    await processDeletedFiles([{ id: 1, url: 'u', dataPurged: false }]);
    expect(await row(1)).toBeDefined();
  });
});
