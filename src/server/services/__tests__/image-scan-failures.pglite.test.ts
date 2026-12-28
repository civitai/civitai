import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { getOwnScanFailurePage } from '~/server/services/image-scan-failures.service';
import { MediaType } from '~/shared/utils/prisma/enums';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const ME = 7;
const OTHER = 8;
const PUBLISHED_POST = 1;
const DRAFT_POST = 2;
const OTHER_POST = 3;

const PERMANENT = `{"error": {"failureClass": "permanent"}}`;
const RETRYING = `{"error": {"failureClass": "transient"}}`;

let pg: PGlite;
const db = pgliteKysely(() => pg);

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int NOT NULL, "publishedAt" timestamp);
    CREATE TABLE "Image" (id int PRIMARY KEY, "userId" int NOT NULL, "postId" int, type text NOT NULL,
      ingestion text NOT NULL, "nsfwLevel" int NOT NULL DEFAULT 0, "scanJobs" jsonb);
    INSERT INTO "Post" VALUES
      (${PUBLISHED_POST}, ${ME}, now() - interval '1 day'),
      (${DRAFT_POST}, ${ME}, NULL),
      (${OTHER_POST}, ${OTHER}, now() - interval '1 day');
    INSERT INTO "Image" (id, "userId", "postId", type, ingestion, "nsfwLevel", "scanJobs") VALUES
      -- mine, failed, published: the expected rows
      (10, ${ME}, ${PUBLISHED_POST}, 'image', 'Error', 0, '${PERMANENT}'),
      (11, ${ME}, ${PUBLISHED_POST}, 'image', 'Error', 0, '${RETRYING}'),
      (12, ${ME}, ${PUBLISHED_POST}, 'image', 'Error', 0, NULL),
      -- mine, failed, in a draft
      (20, ${ME}, ${DRAFT_POST}, 'image', 'Error', 0, '${RETRYING}'),
      -- mine, failed, another type
      (30, ${ME}, ${PUBLISHED_POST}, 'video', 'Error', 0, '${PERMANENT}'),
      -- mine, but scanned, still pending, or failed after a rating
      (40, ${ME}, ${PUBLISHED_POST}, 'image', 'Scanned', 1, NULL),
      (41, ${ME}, ${PUBLISHED_POST}, 'image', 'Pending', 0, NULL),
      (42, ${ME}, ${PUBLISHED_POST}, 'image', 'Error', 1, '${RETRYING}'),
      -- mine, failed, in no post
      (43, ${ME}, NULL, 'image', 'Error', 0, '${RETRYING}'),
      -- someone else's failure
      (50, ${OTHER}, ${OTHER_POST}, 'image', 'Error', 0, '${RETRYING}');
  `);
});

afterAll(async () => {
  await pg?.close();
});

describe('getOwnScanFailurePage', () => {
  it("returns only the caller's own failed, unrated, published rows of the type, newest first", async () => {
    const page = await getOwnScanFailurePage(db, {
      userId: ME,
      type: MediaType.image,
      limit: 10,
    });
    expect(page.items).toEqual([
      { id: 12, scanFailure: 'retrying', scanReason: 'unknown' },
      { id: 11, scanFailure: 'retrying', scanReason: 'temporary' },
      { id: 10, scanFailure: 'permanent', scanReason: 'unreadable' },
    ]);
    expect(page.count).toBe(3);
    expect(page.nextCursor).toBeUndefined();
  });

  it('follows the Draft toggle', async () => {
    const page = await getOwnScanFailurePage(db, {
      userId: ME,
      type: MediaType.image,
      notPublished: true,
      limit: 10,
    });
    expect(page.items).toEqual([{ id: 20, scanFailure: 'retrying', scanReason: 'temporary' }]);
    expect(page.count).toBe(1);
  });

  it('serves one media type', async () => {
    const page = await getOwnScanFailurePage(db, {
      userId: ME,
      type: MediaType.video,
      limit: 10,
    });
    expect(page.items).toEqual([{ id: 30, scanFailure: 'permanent', scanReason: 'unreadable' }]);
  });

  it('pages by id, with the total on the first page', async () => {
    const first = await getOwnScanFailurePage(db, { userId: ME, type: MediaType.image, limit: 2 });
    expect(first.items.map((x) => x.id)).toEqual([12, 11]);
    expect(first.count).toBe(3);
    expect(first.nextCursor).toBe(11);

    const second = await getOwnScanFailurePage(db, {
      userId: ME,
      type: MediaType.image,
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.items.map((x) => x.id)).toEqual([10]);
    expect(second.nextCursor).toBeUndefined();
    // Counted on the first page only.
    expect(second.count).toBeUndefined();
  });
});
