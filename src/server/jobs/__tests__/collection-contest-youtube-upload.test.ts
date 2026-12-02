import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

/**
 * The contest YouTube upload job's real SQL against an in-process Postgres; the upload service is
 * the stubbed fetch. Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { contestCollectionYoutubeUpload } = await import(
  '~/server/jobs/collection-contest-youtube-upload'
);

const UPLOAD_URL = 'https://upload.example.test/videos';
const fetchMock = vi.fn();

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, url text NOT NULL, "mimeType" text, metadata jsonb, type text NOT NULL,
      ingestion "ImageIngestionStatus" NOT NULL, "nsfwLevel" int NOT NULL,
      "modelRestricted" boolean NOT NULL DEFAULT false, "blockedFor" text, "needsReview" text,
      "tosViolation" boolean NOT NULL DEFAULT false, "userId" int NOT NULL
    );
    CREATE TABLE "CollectionItem" (
      "collectionId" int NOT NULL, "imageId" int NOT NULL, status text NOT NULL,
      "updatedAt" timestamp NOT NULL
    );
  `);
});
afterAll(() => db.close());

beforeEach(async () => {
  vi.clearAllMocks();
  await db.exec(`TRUNCATE "Image", "CollectionItem"`);
  const raw = pgliteRaw(db);
  dbMock.dbRead.$queryRaw.mockImplementation(raw.queryRaw as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
  dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
  dbMock.dbRead.collection.findMany.mockResolvedValue([{ id: 1 }] as never);
  dbMock.dbRead.keyValue.findFirst.mockResolvedValue({ value: 'refresh-token' } as never);
  setEnv({ YOUTUBE_VIDEO_UPLOAD_URL: UPLOAD_URL });
  fetchMock.mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetEnv();
});

async function addVideo(id: number, image: Record<string, unknown> = {}) {
  const row = {
    ingestion: 'Scanned',
    nsfwLevel: 1,
    blockedFor: null,
    needsReview: null,
    tosViolation: false,
    ...image,
  };
  await db.query(
    `INSERT INTO "Image" (id, url, metadata, type, ingestion, "nsfwLevel", "blockedFor",
       "needsReview", "tosViolation", "userId")
     VALUES ($1, $2, $3, 'video', $4, $5, $6, $7, $8, 50)`,
    [
      id,
      `uuid-${id}`,
      JSON.stringify({ duration: 60, size: id }),
      row.ingestion,
      row.nsfwLevel,
      row.blockedFor,
      row.needsReview,
      row.tosViolation,
    ]
  );
  await db.query(
    `INSERT INTO "CollectionItem" ("collectionId", "imageId", status, "updatedAt")
     VALUES (1, $1, 'ACCEPTED', NOW())`,
    [id]
  );
}

const run = () => contestCollectionYoutubeUpload.run({}).result;
const uploadedIds = () =>
  fetchMock.mock.calls.map(([, init]) => JSON.parse((init as { body: string }).body).imageId);
const enqueuedIds = async () =>
  (
    await db.query<{ id: number }>(
      `SELECT id FROM "Image" WHERE metadata ? 'youtubeUploadEnqueuedAt' ORDER BY id`
    )
  ).rows.map((r) => r.id);

describe('contest YouTube upload', () => {
  it('uploads a scanned, rated video with no flag and marks it enqueued', async () => {
    await addVideo(1);

    await run();

    expect(uploadedIds()).toEqual([1]);
    expect(fetchMock.mock.calls[0][0]).toBe(UPLOAD_URL);
    expect(await enqueuedIds()).toEqual([1]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a block reason', { blockedFor: 'reason' }],
    ['a review flag', { needsReview: 'tag' }],
    ['an unrated level', { nsfwLevel: 0 }],
    ['a ToS violation', { tosViolation: true }],
  ])('does not upload a video with %s', async (_, image) => {
    await addVideo(1, image);
    await addVideo(2);

    await run();

    expect(uploadedIds()).toEqual([2]);
    expect(await enqueuedIds()).toEqual([2]);
  });

  it('does not upload a video blocked after the batch was read, and uploads it once cleared', async () => {
    await addVideo(1);
    // Block it between the batch read and the per-item check, as a moderator could.
    const answer = dbMock.dbWrite.$queryRaw.getMockImplementation()!;
    dbMock.dbWrite.$queryRaw.mockImplementationOnce((async (...args: unknown[]) => {
      await db.query(`UPDATE "Image" SET "blockedFor" = 'reason' WHERE id = 1`);
      return answer(...(args as [never]));
    }) as never);

    await run();

    expect(uploadedIds()).toEqual([]);
    const attempts = await db.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM "Image" WHERE id = 1`
    );
    expect(attempts.rows[0].metadata).not.toHaveProperty('youtubeUploadEnqueuedAt');
    expect(attempts.rows[0].metadata).not.toHaveProperty('youtubeUploadAttempt');

    // Cleared: the job's lastRun is never advanced, so the next run reads the item again.
    await db.query(`UPDATE "Image" SET "blockedFor" = NULL WHERE id = 1`);
    await run();

    expect(uploadedIds()).toEqual([1]);
    expect(await enqueuedIds()).toEqual([1]);
  });

  it('uploads nothing when the image check fails', async () => {
    await addVideo(1);
    const answer = dbMock.dbWrite.$queryRaw.getMockImplementation()!;
    dbMock.dbWrite.$queryRaw.mockImplementation(((...args: unknown[]) =>
      Array.isArray(args[0])
        ? answer(...(args as [never]))
        : Promise.reject(new Error('primary unavailable'))) as never);

    await run();

    expect(uploadedIds()).toEqual([]);
    expect(await enqueuedIds()).toEqual([]);
  });
});
