import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildCandidatesQuery } from '~/server/services/auto-feature-images.service';
import {
  AUTO_FEATURE_SURFACE,
  buildApplySql,
  buildUndoSql,
} from '~/server/services/curation-exclusion.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SOURCE = 1;
const TARGET = 107;
const IMAGES = [10, 11, 12];

let db: PGlite;

const run = async (q: Prisma.Sql) =>
  (await db.query<{ imageId: number }>(q.text, q.values as unknown[])).rows.map((r) => r.imageId);

const candidates = (excludeApplied: boolean) =>
  run(
    buildCandidatesQuery({
      collectionIds: [SOURCE],
      targetCollectionId: TARGET,
      windowDays: 7,
      excludeApplied,
    })
  ).then((ids) => ids.sort((a, b) => a - b));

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
  // The hand-applied migration itself, so the partial unique index the applier's ON CONFLICT
  // names is the one production gets.
  const sql = readFileSync(
    resolve(
      __dirname,
      '../../../../packages/civitai-db-schema/prisma/migrations/20271231180000_curation_exclusion/migration.sql'
    ),
    'utf8'
  );
  await db.exec(sql);
});

afterAll(async () => {
  await db?.close();
});

describe('curation exclusion on the auto-feature candidate pool', () => {
  it('applies, filters only while the flag is on, and restores on undo', async () => {
    expect(await candidates(true)).toEqual(IMAGES);

    expect(await run(buildApplySql(AUTO_FEATURE_SURFACE, 'p', [10, 11]))).toEqual([10, 11]);
    // A second application of an active exclusion is a no-op, not a duplicate row.
    expect(await run(buildApplySql(AUTO_FEATURE_SURFACE, 'p', [10, 11]))).toEqual([]);

    expect(await candidates(true)).toEqual([12]);
    // Kill: flag off means no filtering, so the pool is whole again with the rows still there.
    expect(await candidates(false)).toEqual(IMAGES);

    // Restore: undo N -> 0 puts them back while the flag is on.
    expect((await run(buildUndoSql(AUTO_FEATURE_SURFACE))).sort()).toEqual([10, 11]);
    expect(await candidates(true)).toEqual(IMAGES);

    // Undo keeps the record, and an undone image can be excluded again.
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "CurationExclusion" WHERE "undoneAt" IS NOT NULL`
    );
    expect(rows[0].n).toBe(2);
    expect(await run(buildApplySql(AUTO_FEATURE_SURFACE, 'p', [10]))).toEqual([10]);
    expect(await candidates(true)).toEqual([11, 12]);
  });

  it('undo by id leaves other active exclusions and other surfaces alone', async () => {
    await run(buildApplySql('other-surface', 'p', [12]));
    await run(buildApplySql(AUTO_FEATURE_SURFACE, 'p', [11]));
    expect(await run(buildUndoSql(AUTO_FEATURE_SURFACE, [11]))).toEqual([11]);
    // 10 is still excluded from auto-feature; 12's row is on another surface and filters nothing here.
    expect(await candidates(true)).toEqual([11, 12]);
  });
});
