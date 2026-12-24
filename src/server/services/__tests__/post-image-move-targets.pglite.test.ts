import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, type vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { POST_IMAGE_LIMIT } from '~/server/common/constants';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

// The move dialog's own SQL on PGlite: each target post's count and cover follow the owner's hold
// rule, as the post editor does.

const { getImageMoveTargets } = await import('~/server/services/post-image-move.service');

const OWNER = 7;
const SOURCE = 100;
const TARGET = 101;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "CollectionMode" AS ENUM ('Contest', 'Bookmark');
    CREATE TABLE "Collection" (id int PRIMARY KEY, mode "CollectionMode");
    CREATE TABLE "Post" (
      id int PRIMARY KEY, title text, "publishedAt" timestamp(3), "userId" int NOT NULL,
      "tosViolation" boolean NOT NULL DEFAULT false, "collectionId" int
    );
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "postId" int, url text, index int, "needsReview" text,
      "userId" int NOT NULL DEFAULT ${OWNER},
      ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned', "blockedFor" text
    );
  `);
  const raw = pgliteRaw(db);
  (dbMock.dbRead.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockImplementation(raw.queryRaw);
});
afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`
    DELETE FROM "Image"; DELETE FROM "Post";
    INSERT INTO "Post" (id, title, "publishedAt", "userId") VALUES
      (${SOURCE}, 'src', now() - interval '1 hour', ${OWNER}),
      (${TARGET}, 'dst', now() - interval '2 hours', ${OWNER});
  `);
});

async function target() {
  const [row] = await getImageMoveTargets({ fromPostId: SOURCE, userId: OWNER, asOwner: true });
  return { coverUrl: row?.coverUrl ?? null, imageCount: row?.imageCount };
}

describe('getImageMoveTargets', () => {
  // Decision (civitai/civitai#12610): a csam hold is withheld from its own owner, so it is
  // neither the cover nor counted; every other hold of theirs is both.
  it.each([
    ['minor', { coverUrl: 'held', imageCount: 2 }],
    ['csam', { coverUrl: 'clean', imageCount: 1 }],
  ])('shows the owner their own image held for %s review as %o', async (hold, expected) => {
    await db.exec(`
      INSERT INTO "Image" (id, "postId", url, index, "needsReview") VALUES
        (1, ${TARGET}, 'held', 0, '${hold}'), (2, ${TARGET}, 'clean', 1, NULL);
    `);
    expect(await target()).toEqual(expected);
  });

  it("leaves another uploader's held image out of the count and the cover", async () => {
    await db.exec(`
      INSERT INTO "Image" (id, "postId", url, index, "needsReview", "userId") VALUES
        (1, ${TARGET}, 'held', 0, 'minor', 99), (2, ${TARGET}, 'clean', 1, NULL, ${OWNER});
    `);
    expect(await target()).toEqual({ coverUrl: 'clean', imageCount: 1 });
  });

  // The move refuses a full post counting every image, so the dialog must too, though the
  // count it shows leaves the withheld one out.
  it('marks a post full when a withheld image takes the last place', async () => {
    await db.exec(`
      INSERT INTO "Image" (id, "postId", url, index, "needsReview")
        SELECT n, ${TARGET}, 'u' || n, n, CASE WHEN n = 1 THEN 'csam' END
        FROM generate_series(1, ${POST_IMAGE_LIMIT}) n;
    `);
    const [row] = await getImageMoveTargets({ fromPostId: SOURCE, userId: OWNER, asOwner: true });
    expect({ imageCount: row?.imageCount, full: row?.full }).toEqual({
      imageCount: POST_IMAGE_LIMIT - 1,
      full: true,
    });
  });

  it('counts a blocked image but never makes it the cover', async () => {
    await db.exec(`
      INSERT INTO "Image" (id, "postId", url, index, ingestion) VALUES
        (1, ${TARGET}, 'blocked', 0, 'Blocked'), (2, ${TARGET}, 'clean', 1, 'Scanned');
    `);
    expect(await target()).toEqual({ coverUrl: 'clean', imageCount: 2 });
  });
});
