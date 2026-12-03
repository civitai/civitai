import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildCandidatesQuery } from '~/server/services/auto-feature-images.service';
import {
  AUTO_FEATURE_SURFACE,
  buildInsertSql,
  buildUndoneSql,
  buildUndoSql,
  withoutExcluded,
} from '~/server/services/curation-exclusion.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SOURCE = 1;
const TARGET = 107;
const IMAGES = [10, 11, 12];

let db: PGlite;

const migrationSql = () =>
  readFileSync(
    resolve(
      __dirname,
      '../../../../packages/civitai-db-schema/prisma/migrations/20271231184217_curation_exclusion/migration.sql'
    ),
    'utf8'
  );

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
    CREATE DOMAIN "ImageIngestionStatus" AS TEXT;
    CREATE TABLE "User" (id int PRIMARY KEY, "deletedAt" timestamp(3), "bannedAt" timestamp(3));
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL, "nsfwLevel" int NOT NULL, ingestion text NOT NULL,
      poi boolean NOT NULL, minor boolean NOT NULL, "acceptableMinor" boolean NOT NULL DEFAULT false, "needsReview" text, "blockedFor" text,
      type text NOT NULL DEFAULT 'image'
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
    await db.exec(migrationSql());
    expect(await pool(true)).toEqual(IMAGES);

    await db.exec(`INSERT INTO "CurationExclusion" (surface, "imageId", policy)
      VALUES ('${AUTO_FEATURE_SURFACE}', 10, 'p'), ('${AUTO_FEATURE_SURFACE}', 11, 'p')`);

    expect(await pool(true)).toEqual([12]);
    expect(await pool(null)).toEqual([12]);
    expect(await pool(false)).toEqual(IMAGES);

    expect(await query(buildUndoSql(AUTO_FEATURE_SURFACE, [10]))).toEqual([{ imageId: 10 }]);
    expect(await pool(true)).toEqual([10, 12]);
    expect(await query(buildUndoSql(AUTO_FEATURE_SURFACE, 'all', 'p'))).toEqual([{ imageId: 11 }]);
    expect(await pool(true)).toEqual(IMAGES);
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "CurationExclusion" WHERE "undoneAt" IS NOT NULL`
    );
    expect(rows[0].n).toBe(2);
  });

  // Decided in civitai/civitai#11123: an undo sticks. Re-excluding an image the policy already
  // excluded once would silently reverse a moderator's undo on the next run.
  it('writes one active row per image; a repeat is a no-op, and an undo sticks', async () => {
    await db.exec(migrationSql());
    await db.exec(`TRUNCATE "CurationExclusion"`);
    const insert = (ids: number[]) =>
      query(buildInsertSql(AUTO_FEATURE_SURFACE, 'test-policy', ids));

    expect(await insert([10])).toEqual([{ imageId: 10 }]);
    // 10 is already active; 12 is the control that is written.
    expect(await insert([10, 12])).toEqual([{ imageId: 12 }]);
    expect(await pool(true)).toEqual([11]);

    await query(buildUndoSql(AUTO_FEATURE_SURFACE, [10]));
    // 10 was undone, so the same policy leaves it; 11 is the control, never excluded, so it is written.
    expect(await insert([10, 11])).toEqual([{ imageId: 11 }]);
    expect(await pool(true)).toEqual([10]);
    // What the selector reads to keep 10: undone for this policy. 11 is still active; another
    // policy's undo list is empty.
    expect(await query(buildUndoneSql(AUTO_FEATURE_SURFACE, 'test-policy', [10, 11]))).toEqual([
      { imageId: 10 },
    ]);
    expect(await query(buildUndoneSql(AUTO_FEATURE_SURFACE, 'other-policy', [10]))).toEqual([]);
  });

  // Rolling back one policy is `buildUndoSql(surface, 'all', policy)`: it must not undo another
  // policy's exclusions. Unscoped 'all' would undo 11 too.
  it("rolls back only the named policy's rows on 'all'", async () => {
    await db.exec(migrationSql());
    await db.exec(`TRUNCATE "CurationExclusion"`);
    await query(buildInsertSql(AUTO_FEATURE_SURFACE, 'mod-v3-head', [10, 12]));
    await query(buildInsertSql(AUTO_FEATURE_SURFACE, 'other-policy', [11]));

    const undone = await query(buildUndoSql(AUTO_FEATURE_SURFACE, 'all', 'mod-v3-head'));
    expect(undone.map((r) => r.imageId).sort((a, b) => a - b)).toEqual([10, 12]);
    expect(await pool(true)).toEqual([10, 12]);
  });

  // Ruled for civitai/civitai#11170 by the moderation lead: an unscoped 'all' would undo every
  // policy's exclusions, so it refuses. Don't make the policy optional again.
  it("refuses 'all' without a policy; an id list without one is allowed", () => {
    // @ts-expect-error -- the overloads require a policy with 'all'
    expect(() => buildUndoSql(AUTO_FEATURE_SURFACE, 'all')).toThrow('requires a policy');
    expect(() => buildUndoSql(AUTO_FEATURE_SURFACE, 'all', '')).toThrow('requires a policy');
    expect(() => buildUndoSql(AUTO_FEATURE_SURFACE, [10])).not.toThrow();
  });
});
