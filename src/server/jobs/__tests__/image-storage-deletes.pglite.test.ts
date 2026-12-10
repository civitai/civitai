import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The job's own SQL against Postgres: what it reads, what it removes and what it marks. The
 * mocked-SQL suite (`image-storage-deletes.test.ts`) pins the statements' shape; this pins what
 * they do to the rows, including a row of another queue type for the same image.
 */

const { mockDeleteImageFromS3, probe } = vi.hoisted(() => ({
  mockDeleteImageFromS3: vi.fn(),
  // The client upload as storage reports it now: its etag, absent, or a failed request.
  probe: {
    etag: '"v1"' as string | 'absent' | 'error',
    /** Runs at the HEAD, after the run read its holders and before the delete. */
    onHead: undefined as undefined | (() => Promise<unknown>),
  },
}));

// Hand-listed rather than spread from the real module, which builds module-scope caches on import.
vi.mock('~/server/services/image.service', () => ({ deleteImageFromS3: mockDeleteImageFromS3 }));
vi.mock('~/env/other', () => ({ isProd: true }));
// The storage boundary: the probe backend's client is a fake that answers each HEAD.
vi.mock('~/utils/s3-utils', () => ({
  getImageUploadProbeBackend: async () => ({
    bucket: 'b',
    s3: {
      send: async () => {
        await probe.onHead?.();
        if (probe.etag === 'absent') throw Object.assign(new Error('nf'), { name: 'NotFound' });
        if (probe.etag === 'error') throw new Error('timeout');
        return { ETag: probe.etag, ContentLength: 1 };
      },
    },
  }),
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { imageStorageDeletes } from '~/server/jobs/image-storage-deletes';

vi.setConfig({ hookTimeout: 60_000 });

const DELETED_ID = 21;
const SKIPPED_ID = 22;
const FAILED_ID = 23;
const QUEUED_AT = '2026-01-01 00:00:00';

const OUTCOMES: Record<string, 'deleted' | 'skipped' | 'failed'> = {
  'key-deleted': 'deleted',
  'key-skipped': 'skipped',
  'key-failed': 'failed',
};

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "EntityType" AS ENUM ('Image', 'Post');
    CREATE TYPE "JobQueueType" AS ENUM ('ImageStorageDelete', 'BlockedImageDelete', 'UploadSourceDelete');
    CREATE TABLE "JobQueue" (
      "entityId" int NOT NULL, "entityType" "EntityType" NOT NULL, type "JobQueueType" NOT NULL,
      data jsonb, "createdAt" timestamp NOT NULL DEFAULT now(),
      UNIQUE ("entityType", "entityId", type)
    );
    -- What uploadSourceKeyHolders and the block-hold check read.
    CREATE TABLE "Image" (id int PRIMARY KEY, url text, "sourceKey" text);
    CREATE TABLE "ImageConnection" ("imageId" int, "entityId" int, "entityType" text);
    CREATE TABLE "Article" (id int PRIMARY KEY, content text);
    CREATE TABLE "Model" (id int PRIMARY KEY, description text, "sfwDescription" text);
    CREATE TABLE "ComicPanel" ("imageUrl" text, metadata jsonb);
    CREATE TABLE "Feedback" (context jsonb);
    CREATE TABLE "ArticleContentLinkHold" (deferred text[]);
    CREATE TABLE "Cosmetic" (id int, data jsonb);
    CREATE TABLE "CosmeticShopItem" ("cosmeticId" int, meta jsonb);
    CREATE TABLE "ItemDefinition" ("imageUrl" text);
    CREATE TABLE "ImageCdnShopTakedown" (url text);
    CREATE TABLE "UploadSourceBlockHold" (key text, "imageId" int);
  `);
});
afterAll(() => db.close());

beforeEach(async () => {
  vi.clearAllMocks();
  probe.etag = '"v1"';
  probe.onHead = undefined;
  setEnv({ DATABASE_IS_PROD: true });
  const raw = pgliteRaw(db);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
  dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
  mockDeleteImageFromS3.mockImplementation(async ({ url }: { url: string }) => OUTCOMES[url]);
  await db.exec(`
    TRUNCATE "JobQueue", "Image", "UploadSourceBlockHold";
    INSERT INTO "JobQueue" ("entityId", "entityType", type, data, "createdAt") VALUES
      (${DELETED_ID}, 'Image', 'ImageStorageDelete', '{"url": "key-deleted"}', '${QUEUED_AT}'),
      (${SKIPPED_ID}, 'Image', 'ImageStorageDelete', '{"url": "key-skipped"}', '${QUEUED_AT}'),
      (${FAILED_ID}, 'Image', 'ImageStorageDelete', '{"url": "key-failed"}', '${QUEUED_AT}'),
      -- Another queue's row for an image whose storage delete succeeds.
      (${DELETED_ID}, 'Image', 'BlockedImageDelete', NULL, '${QUEUED_AT}');
  `);
});

const runJob = () =>
  imageStorageDeletes.run({} as Parameters<typeof imageStorageDeletes.run>[0]).result as Promise<
    Record<string, unknown>
  >;

const queueRows = async () =>
  (
    await db.query<{ entityId: number; type: string; data: unknown; createdAt: string }>(
      `SELECT "entityId", type::text AS type, data, to_char("createdAt", 'YYYY-MM-DD HH24:MI:SS') AS "createdAt"
       FROM "JobQueue" ORDER BY "entityId", type`
    )
  ).rows;

describe('image-storage-deletes against Postgres', () => {
  it('removes deleted and skipped keys, keeps a failed one marked and unaged, and leaves other queues alone', async () => {
    expect(await runJob()).toMatchObject({ deleted: 1, skipped: 1, failed: 1 });

    expect(mockDeleteImageFromS3.mock.calls.map(([arg]) => arg.id).sort()).toEqual([
      DELETED_ID,
      SKIPPED_ID,
      FAILED_ID,
    ]);
    expect(await queueRows()).toEqual([
      { entityId: DELETED_ID, type: 'BlockedImageDelete', data: null, createdAt: QUEUED_AT },
      {
        entityId: FAILED_ID,
        type: 'ImageStorageDelete',
        data: { url: 'key-failed', attempted: true },
        createdAt: QUEUED_AT,
      },
    ]);
  });

  it('keeps a row a delete upgraded to every version while this run deleted its key', async () => {
    mockDeleteImageFromS3.mockImplementation(async ({ id, url }: { id: number; url: string }) => {
      if (id === DELETED_ID)
        await db.exec(
          `UPDATE "JobQueue" SET data = '{"url": "key-deleted", "allVersions": true}'
           WHERE "entityId" = ${DELETED_ID} AND type = 'ImageStorageDelete'`
        );
      return OUTCOMES[url];
    });

    await runJob();

    expect(
      (await queueRows()).filter((row) => row.type === 'ImageStorageDelete').map((row) => row.data)
    ).toEqual([
      { url: 'key-deleted', allVersions: true },
      { url: 'key-failed', attempted: true },
    ]);
  });

  it('retries a failed key without purging again, and keeps it while it still fails', async () => {
    await runJob();
    mockDeleteImageFromS3.mockClear();

    await runJob();

    expect(mockDeleteImageFromS3).toHaveBeenCalledTimes(1);
    expect(mockDeleteImageFromS3.mock.calls[0][0]).toMatchObject({
      id: FAILED_ID,
      url: 'key-failed',
      purgeOnFailure: false,
    });
    expect((await queueRows()).filter((row) => row.type === 'ImageStorageDelete')).toEqual([
      {
        entityId: FAILED_ID,
        type: 'ImageStorageDelete',
        data: { url: 'key-failed', attempted: true },
        createdAt: QUEUED_AT,
      },
    ]);
  });

  // Newest first, so one delete is not queued behind a whole account's wipe; a retry after all of
  // them, so keys that keep failing cannot hold back new deletes.
  it('takes the newest first-attempts first, and retries after them', async () => {
    await db.exec(`
      TRUNCATE "JobQueue";
      INSERT INTO "JobQueue" ("entityId", "entityType", type, data, "createdAt") VALUES
        (31, 'Image', 'ImageStorageDelete', '{"url": "key-deleted"}', '2026-01-01'),
        (32, 'Image', 'ImageStorageDelete', '{"url": "key-deleted"}', '2026-01-02'),
        (33, 'Image', 'ImageStorageDelete', '{"url": "key-deleted", "attempted": true}', '2026-01-03');
    `);

    await runJob();

    expect(mockDeleteImageFromS3.mock.calls.map(([arg]) => arg.id)).toEqual([32, 31, 33]);
  });

  // A share of each run goes to the oldest rows, so a wipe's newer rows cannot crowd an old one out of the batch.
  it('still takes the oldest first attempt behind more newer rows than one run takes', async () => {
    await db.exec(`
      TRUNCATE "JobQueue";
      INSERT INTO "JobQueue" ("entityId", "entityType", type, data, "createdAt") VALUES
        (1, 'Image', 'ImageStorageDelete', '{"url": "key-deleted"}', '2025-01-01');
      INSERT INTO "JobQueue" ("entityId", "entityType", type, data, "createdAt")
      SELECT 1000 + n, 'Image', 'ImageStorageDelete', '{"url": "key-deleted"}',
        timestamp '2026-01-01' + n * interval '1 second'
      FROM generate_series(1, 600) n;
    `);

    await runJob();

    const taken = mockDeleteImageFromS3.mock.calls.map(([arg]) => arg.id);
    expect(taken).toContain(1);
    expect(taken.slice(0, 3)).toEqual([1600, 1599, 1598]);
  });

  describe('with the client upload key a deleted row was copied from', () => {
    const SOURCE = '11111111-1111-4111-8111-111111111111';
    const queueSource = () =>
      db.exec(`UPDATE "JobQueue" SET data = '{"url": "key-deleted", "sourceKey": "${SOURCE}"}'
        WHERE "entityId" = ${DELETED_ID} AND type = 'ImageStorageDelete';
        INSERT INTO "JobQueue" ("entityId", "entityType", type, data)
        VALUES (${DELETED_ID}, 'Image', 'UploadSourceDelete', '{"key": "${SOURCE}", "sourceEtag": "\\"v1\\""}')`);
    const sourceDeletes = () =>
      mockDeleteImageFromS3.mock.calls.map(([arg]) => arg).filter((arg) => arg.url === SOURCE);
    const storageRow = async (id: number) =>
      (await queueRows()).find((row) => row.entityId === id && row.type === 'ImageStorageDelete');

    it('deletes it after the file, as a retry of its own row', async () => {
      await queueSource();
      await runJob();
      expect(sourceDeletes()).toEqual([
        expect.objectContaining({ id: DELETED_ID, purgeOnFailure: true, queueOnFailure: false }),
      ]);
      expect(await storageRow(DELETED_ID)).toBeUndefined();
    });

    it('leaves it to the sweep when its bytes changed since the copy', async () => {
      await queueSource();
      probe.etag = '"v2"';
      await runJob();
      expect(sourceDeletes()).toEqual([]);
      expect(await storageRow(DELETED_ID)).toBeUndefined();
    });

    it("leaves it to the sweep when this row's copy queued no sweep row for it", async () => {
      await queueSource();
      await db.exec(`DELETE FROM "JobQueue" WHERE type = 'UploadSourceDelete'`);
      await runJob();
      expect(sourceDeletes()).toEqual([]);
    });

    it('retries when storage cannot say what it holds', async () => {
      await queueSource();
      probe.etag = 'error';
      await runJob();
      expect(sourceDeletes()).toEqual([]);
      expect((await storageRow(DELETED_ID))?.data).toMatchObject({ attempted: true });
    });

    it('keeps it while another image row still uses it', async () => {
      await queueSource();
      await db.exec(`INSERT INTO "Image" (id, url) VALUES (99, '${SOURCE}')`);
      await runJob();
      expect(sourceDeletes()).toEqual([]);
      expect(await storageRow(DELETED_ID)).toBeUndefined();
    });

    it('🔴 keeps it when an image row names it after the run read its holders', async () => {
      await queueSource();
      probe.onHead = () => db.exec(`INSERT INTO "Image" (id, url) VALUES (99, '${SOURCE}')`);
      await runJob();
      expect(sourceDeletes()).toEqual([]);
    });

    // The queued shape is the same whoever deleted the row, so this is also the erasure case.
    it("keeps it while a block hold names it, even on the owner's erasure", async () => {
      await queueSource();
      await db.exec(`INSERT INTO "UploadSourceBlockHold" (key, "imageId") VALUES ('${SOURCE}', 7)`);
      await runJob();
      expect(sourceDeletes()).toEqual([]);
    });

    it('retries a failed delete of it on the same row, with the key', async () => {
      await queueSource();
      mockDeleteImageFromS3.mockImplementation(async ({ url }: { url: string }) =>
        url === SOURCE ? 'failed' : OUTCOMES[url]
      );
      await runJob();
      expect((await storageRow(DELETED_ID))?.data).toEqual({
        url: 'key-deleted',
        sourceKey: SOURCE,
        attempted: true,
      });
    });
  });
});
