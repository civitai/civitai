import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildCandidatesQuery } from '~/server/services/auto-feature-images.service';
import {
  AUTO_FEATURE_SURFACE,
  buildUndoSql,
  withoutExcluded,
} from '~/server/services/curation-exclusion.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SOURCE = 1;
const TARGET = 107;
const IMAGES = [10, 11, 12];

let db: PGlite;

const query = async (q: Prisma.Sql) =>
  (await db.query<{ imageId: number }>(q.text, q.values as unknown[])).rows;

/** The auto-feature pool as `runAutoFeatureImages` sees it for a flag value: query, then filter. */
const pool = async (flag: boolean | null) => {
  const fetched = await query(
    buildCandidatesQuery({ collectionIds: [SOURCE], targetCollectionId: TARGET, windowDays: 7 })
  );
  const { candidates } = await withoutExcluded(fetched, flag, query);
  return candidates.map((c) => c.imageId).sort((a, b) => a - b);
};

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "User" (id int PRIMARY KEY, "deletedAt" timestamp(3), "bannedAt" timestamp(3));
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL, "nsfwLevel" int NOT NULL, ingestion text NOT NULL,
      poi boolean NOT NULL, minor boolean NOT NULL, "needsReview" text
    );
    CREATE TABLE "CollectionItem" (
      id serial PRIMARY KEY, "collectionId" int NOT NULL, "imageId" int, status text NOT NULL,
      "createdAt" timestamp(3) NOT NULL, "reviewedAt" timestamp(3)
    );
    CREATE TABLE "ImageReaction" (id serial PRIMARY KEY, "imageId" int NOT NULL, "createdAt" timestamp(3) NOT NULL);
    INSERT INTO "User" (id) VALUES (1);
    INSERT INTO "Image" (id, "userId", "nsfwLevel", ingestion, poi, minor)
      SELECT id, 1, 1, 'Scanned', false, false FROM unnest(ARRAY[${IMAGES}]) AS id;
    INSERT INTO "CollectionItem" ("collectionId", "imageId", status, "createdAt")
      SELECT ${SOURCE}, id, 'ACCEPTED', now() - interval '1 hour' FROM unnest(ARRAY[${IMAGES}]) AS id;
  `);
});

afterAll(async () => {
  await db?.close();
});

describe('curation exclusion on the auto-feature candidate pool', () => {
  it('with the flag false (the kill), never reads the table', async () => {
    const throwing = async () => {
      throw new Error('relation "CurationExclusion" does not exist');
    };
    const fetched = IMAGES.map((imageId) => ({ imageId }));
    expect(await withoutExcluded(fetched, false, throwing)).toEqual({
      candidates: fetched,
      excluded: 0,
    });
  });

  // Each step pairs an excluded image (10, 11) with an unexcluded control (12).
  // Decided in civitai/civitai#11105: an UNREADABLE flag keeps filtering, so a Flipt outage never
  // re-features an excluded image; only an explicit false is the kill. Don't "simplify" null to off.
  it('filters while on or unreadable, restores on kill and on undo', async () => {
    // The hand-applied migration itself.
    await db.exec(
      readFileSync(
        resolve(
          __dirname,
          '../../../../packages/civitai-db-schema/prisma/migrations/20271231184217_curation_exclusion/migration.sql'
        ),
        'utf8'
      )
    );
    expect(await pool(true)).toEqual(IMAGES);

    await db.exec(`INSERT INTO "CurationExclusion" (surface, "imageId", policy)
      VALUES ('${AUTO_FEATURE_SURFACE}', 10, 'p'), ('${AUTO_FEATURE_SURFACE}', 11, 'p')`);

    expect(await pool(true)).toEqual([12]);
    // Unreadable flag (Flipt down): existing exclusions keep filtering.
    expect(await pool(null)).toEqual([12]);
    // Kill: false puts both back, with the rows still there.
    expect(await pool(false)).toEqual(IMAGES);

    // Restore: undo puts them back with the flag on, and keeps the record.
    expect(await query(buildUndoSql(AUTO_FEATURE_SURFACE, [10]))).toEqual([{ imageId: 10 }]);
    expect(await pool(true)).toEqual([10, 12]);
    expect(await query(buildUndoSql(AUTO_FEATURE_SURFACE, 'all'))).toEqual([{ imageId: 11 }]);
    expect(await pool(true)).toEqual(IMAGES);
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "CurationExclusion" WHERE "undoneAt" IS NOT NULL`
    );
    expect(rows[0].n).toBe(2);
  });
});
