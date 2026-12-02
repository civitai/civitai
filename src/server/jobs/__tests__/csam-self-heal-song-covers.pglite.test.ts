import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UNHELD_SONG_COVERS_SQL } from '~/server/jobs/csam-blocklist-self-heal';

/**
 * The self-heal's song-hold pick: a song's own cover removed for CSAM, whose song is not held for
 * csam review yet. Ids are invented.
 */

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL, type text NOT NULL DEFAULT 'image',
      "postId" int, "blockedFor" text, "needsReview" text
    );
    CREATE TABLE "Track" ("imageId" int PRIMARY KEY, "coverImageId" int);
    INSERT INTO "Image" (id, "userId", type, "postId", "blockedFor", "needsReview") VALUES
      (1, 7, 'audio', 10, NULL, NULL), (101, 7, 'image', NULL, 'CSAM', NULL),
      (2, 7, 'audio', 10, NULL, 'csam'), (102, 7, 'image', NULL, 'CSAM', NULL),
      (3, 7, 'audio', 10, NULL, NULL), (103, 7, 'image', NULL, 'moderated', NULL),
      (4, 7, 'audio', 10, NULL, NULL), (104, 8, 'image', NULL, 'CSAM', NULL),
      (5, 7, 'audio', 10, NULL, NULL), (105, 7, 'image', 11, 'CSAM', NULL),
      (6, 7, 'audio', 10, NULL, NULL), (106, 7, 'image', NULL, 'tos,CSAM', NULL);
    INSERT INTO "Track" VALUES (1, 101), (2, 102), (3, 103), (4, 104), (5, 105), (6, 106);
  `);
});
afterAll(() => db.close());

describe('the covers whose songs the self-heal holds', () => {
  it("picks a song's own CSAM-removed cover whose song is not held, and no other", async () => {
    const { rows } = await db.query<{ id: number }>(UNHELD_SONG_COVERS_SQL);
    // 102: song already held. 103: not CSAM. 104: another owner's image. 105: in a post.
    expect(rows.map((r) => r.id)).toEqual([101, 106]);
  });
});
