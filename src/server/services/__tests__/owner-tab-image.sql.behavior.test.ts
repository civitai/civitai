import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { imageHasMetaSql, ownerTabImageSql } from '~/server/common/image-visibility';

// The review, level and acceptableMinor checks of the owner's own media tab (getAllImages with
// `ownerSeesHeld`), run as SQL over seeded rows. csam and minor holds exist only here, never on prod.

const OWNER = 1;
const STRANGER = 2;
const PG = 1;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int, "nsfwLevel" int, "needsReview" text,
      ingestion "ImageIngestionStatus" DEFAULT 'Scanned', "nsfwLevelLocked" boolean DEFAULT false,
      metadata jsonb DEFAULT '{}', "scanJobs" jsonb DEFAULT '{}', "acceptableMinor" boolean NOT NULL DEFAULT false,
      meta jsonb DEFAULT '{"prompt": "a"}', "hideMeta" boolean NOT NULL DEFAULT false
    );
    INSERT INTO "Image" (id, "userId", "nsfwLevel", ingestion, "acceptableMinor", "needsReview") VALUES
      (1, ${OWNER}, 1, 'Scanned', false, NULL),       -- plain, visible to everyone
      (2, ${OWNER}, 1, 'Scanned', false, 'minor'),    -- held for minor review
      (3, ${OWNER}, 1, 'Scanned', false, 'csam'),     -- held for csam review
      (4, ${OWNER}, 1, 'Scanned', false, 'poi'),      -- held for another review
      (5, ${OWNER}, 0, 'Scanned', false, 'tag'),      -- held, unrated
      (6, ${OWNER}, 1, 'Scanned', true, NULL),        -- acceptableMinor
      (7, ${OWNER}, 0, 'Pending', false, NULL),       -- still being scanned
      (8, ${OWNER}, 0, 'Rescan', false, NULL),        -- rescanning
      (9, ${OWNER}, 1, 'Error', false, NULL),         -- scan errored, rated
      (10, ${OWNER}, 0, 'Error', false, NULL),        -- scan errored, unrated
      (20, ${OWNER}, 0, 'NotFound', false, NULL),     -- original gone
      (21, ${OWNER}, 1, 'Blocked', false, NULL),      -- Blocked ingestion
      (22, ${OWNER}, 32, 'Scanned', false, NULL),     -- Blocked level: never a selectable browsing level
      (23, ${OWNER}, 4, 'Scanned', false, NULL),      -- rated outside the level
      (24, ${OWNER}, 0, 'PendingManualAssignment', false, NULL),
      (25, ${OWNER}, 4, 'Pending', false, 'minor'),   -- held, rated outside the level
      (26, ${OWNER}, 1, 'Error', false, NULL),        -- see the UPDATE below: rated by a moderator
      (27, ${OWNER}, 1, 'NotFound', false, NULL),     -- see the UPDATE below: rated, original gone
      (30, ${STRANGER}, 1, 'Scanned', false, NULL),   -- another user's plain image
      (31, ${STRANGER}, 1, 'Scanned', false, 'minor'),
      (32, ${STRANGER}, 0, 'Pending', false, NULL),
      (33, ${STRANGER}, 1, 'Scanned', true, NULL),
      (34, ${STRANGER}, 1, 'Error', false, NULL),
      (35, ${STRANGER}, 1, 'Error', false, NULL);     -- see the UPDATE below: rated by a moderator
    UPDATE "Image" SET "nsfwLevelLocked" = true WHERE id IN (26, 27, 35);
    UPDATE "Image" SET meta = NULL WHERE id IN (1, 3);
    UPDATE "Image" SET "hideMeta" = true WHERE id IN (6, 7);
  `);
});
afterAll(() => db.close());

const visibleTo = async (viewerId: number) => {
  const sql = Prisma.sql`SELECT i.id FROM "Image" i WHERE ${ownerTabImageSql(
    viewerId,
    PG
  )} ORDER BY i.id`;
  return (await db.query<{ id: number }>(sql.text, sql.values)).rows.map((r) => r.id);
};

/** Today's checks for every viewer: what getAllImages applies without `ownerSeesHeld`. */
const todays = async () => {
  const { rows } = await db.query<{ id: number }>(
    `SELECT i.id FROM "Image" i WHERE i."needsReview" IS NULL AND i."acceptableMinor" = FALSE
      AND (i."nsfwLevel" & ${PG}) != 0 AND i."nsfwLevel" != 0
      AND (i.ingestion = 'Scanned' OR (i."nsfwLevelLocked" AND i.ingestion NOT IN ('Blocked', 'NotFound'))) ORDER BY i.id`
  );
  return rows.map((r) => r.id);
};

describe("the owner's own media tab", () => {
  it('shows the owner each held review type but csam, acceptableMinor, and their Pending, Rescan and Error images', async () => {
    expect(await visibleTo(OWNER)).toEqual([1, 2, 4, 5, 6, 7, 8, 9, 10, 26, 30, 35]);
  });

  it('keeps an image held for csam review from its own owner', async () => {
    expect(await visibleTo(OWNER)).not.toContain(3);
  });

  it('keeps NotFound, Blocked, a level outside the browsing level, and PendingManualAssignment out', async () => {
    const own = await visibleTo(OWNER);
    for (const id of [20, 21, 22, 23, 24, 25, 27]) expect(own, `image ${id}`).not.toContain(id);
  });

  it("gives another viewer exactly today's checks: none of the owner's held or scanning images", async () => {
    const stranger = await visibleTo(STRANGER);
    // The stranger's own images take the owner arm here; the owner's rows are what is checked.
    expect(stranger.filter((id) => id < 30)).toEqual((await todays()).filter((id) => id < 30));
    // 26 was rated by a moderator, so it is reviewed and shows to anyone.
    expect(stranger.filter((id) => id < 30)).toEqual([1, 26]);
  });

  it("lets nobody see another user's held, acceptableMinor or scanning images", async () => {
    // 35 is reviewed: a moderator rated it, so anyone may see it.
    expect((await visibleTo(OWNER)).filter((id) => id >= 30)).toEqual([30, 35]);
  });
});

describe("the owner's own media tab with the metadata filter", () => {
  it('drops images without metadata or with it hidden, held ones included, and keeps the rest', async () => {
    const sql = Prisma.sql`SELECT i.id FROM "Image" i
      WHERE ${ownerTabImageSql(OWNER, PG)} AND ${imageHasMetaSql()} ORDER BY i.id`;
    const ids = (await db.query<{ id: number }>(sql.text, sql.values)).rows.map((r) => r.id);
    // 1 and 3 (held for csam review) have no metadata; 6 and 7 hide it. 2 is held, with metadata.
    expect(ids).toEqual([2, 4, 5, 8, 9, 10, 26, 30, 35]);
  });
});
