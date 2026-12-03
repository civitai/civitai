import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tagLevelRecomputeSql } from '~/server/utils/tag-level-recompute-sql';

/**
 * The main app's tag recompute (the tag write's re-rating and `updateNsfwLevel`) runs the real
 * `update_nsfw_levels_new` over the images it is given: a song is rated only by its own scans, so
 * a tag write never recomputes it from its tags. Ids are invented.
 */

const MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20270105120000_update_nsfw_levels_new_judge_rating_floor/migration.sql'
);

const R = 4;
const X = 8;
const PICTURE = 1;
const SONG = 2;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Tag" (id int PRIMARY KEY, "nsfwLevel" int NOT NULL);
    CREATE TABLE "TagsOnImageDetails" (
      "imageId" int NOT NULL, "tagId" int NOT NULL, disabled boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "Image" (
      id int PRIMARY KEY, type text NOT NULL DEFAULT 'image', "nsfwLevel" int NOT NULL,
      "nsfwLevelLocked" boolean NOT NULL DEFAULT false, ingestion text NOT NULL DEFAULT 'Scanned',
      "blockedFor" text, "needsReview" text, "scanJobs" jsonb, metadata jsonb
    );
    INSERT INTO "Tag" VALUES (1, ${R});
    INSERT INTO "Image" (id, type, "nsfwLevel") VALUES (${PICTURE}, 'image', ${X}), (${SONG}, 'audio', ${X});
    INSERT INTO "TagsOnImageDetails" ("imageId", "tagId") VALUES (${PICTURE}, 1), (${SONG}, 1);
  `);
  await db.exec(readFileSync(MIGRATION, 'utf8'));
  const recompute = tagLevelRecomputeSql([PICTURE, SONG]);
  if (!recompute) throw new Error('the recompute ran on no image');
  await db.exec(recompute);
});
afterAll(() => db.close());

const levelOf = async (id: number) =>
  (await db.query<{ nsfwLevel: number }>(`SELECT "nsfwLevel" FROM "Image" WHERE id = $1`, [id]))
    .rows[0].nsfwLevel;

describe('the tag recompute', () => {
  it('leaves a song at the level its own scans gave it, though its tags rate lower', async () => {
    expect(await levelOf(SONG)).toBe(X);
  });

  it('control: re-rates a picture from its tags', async () => {
    expect(await levelOf(PICTURE)).toBe(R);
  });

  it('runs on no image for an empty or non-integer id list', () => {
    expect(tagLevelRecomputeSql([])).toBeNull();
    expect(tagLevelRecomputeSql([1.5, Number.NaN])).toBeNull();
  });
});
