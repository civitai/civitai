import type { PGlite } from '@electric-sql/pglite';
import { freshPglite } from '../../../test/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import { HELD_TAB_TABLE_SQL } from '../../../test/held-image-tables';

/**
 * A block keeps the moderator-only review flag, so that queue has to list removed images as well:
 * otherwise a removed, flagged image is held from the purge with no page that can reach it. Every
 * other queue still lists only live images.
 */

// PGlite boots a WASM Postgres; under a full parallel run that alone can pass the default hook budget.
vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

vi.mock('../db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
  get dbWrite() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
}));

const { getImageReviewQueue, getImageReviewCounts } = await import('../image-review.service');

const SCHEMA = `
CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'PendingManualAssignment');
CREATE TABLE "User" ("id" INTEGER PRIMARY KEY, "username" TEXT, "image" TEXT);
CREATE TABLE "Post" ("id" INTEGER PRIMARY KEY, "title" TEXT);
CREATE TABLE "Image" (
  "id" INTEGER PRIMARY KEY,
  "url" TEXT NOT NULL DEFAULT 'u',
  "nsfwLevel" INTEGER NOT NULL DEFAULT 1,
  "width" INTEGER,
  "height" INTEGER,
  "type" TEXT NOT NULL DEFAULT 'image',
  "mimeType" TEXT,
  "needsReview" TEXT,
  "minor" BOOLEAN NOT NULL DEFAULT FALSE,
  "poi" BOOLEAN NOT NULL DEFAULT FALSE,
  "modelRestricted" BOOLEAN NOT NULL DEFAULT FALSE,
  "acceptableMinor" BOOLEAN NOT NULL DEFAULT FALSE,
  "blockedFor" TEXT,
  "ingestion" "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
  "metadata" JSONB,
  "meta" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  "postId" INTEGER,
  "userId" INTEGER NOT NULL DEFAULT 7
);
CREATE TABLE "ImageConnection" ("imageId" INTEGER, "entityType" TEXT, "entityId" INTEGER);
CREATE TABLE "ModActivity" ("id" SERIAL PRIMARY KEY, "userId" INTEGER, "entityType" TEXT, "activity" TEXT, "entityId" INTEGER, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(), "details" JSONB);
CREATE TABLE "ImageTagForReview" ("imageId" INTEGER, "tagId" INTEGER);
CREATE TABLE "Tag" ("id" INTEGER PRIMARY KEY, "name" TEXT, "nsfwLevel" INTEGER, "type" TEXT);
CREATE TABLE "CsamReport" ("id" SERIAL PRIMARY KEY, "userId" INTEGER, "reportSentAt" TIMESTAMP(3), "images" JSONB NOT NULL DEFAULT '[]', "details" JSONB, "type" TEXT NOT NULL DEFAULT 'Image');
${HELD_TAB_TABLE_SQL}
`;

// Every level, Blocked included, so the browsing-level filter is not what decides a row.
const ALL_LEVELS = 63;

let db: PGlite;

beforeAll(async () => {
  db = await freshPglite();
  await db.exec(SCHEMA);
  await db.exec(`
    INSERT INTO "User" ("id", "username") VALUES (7, 'uploader');
    INSERT INTO "Image" ("id", "needsReview", "ingestion", "nsfwLevel") VALUES
      (1, 'csam', 'Scanned', 4),
      (2, 'csam', 'Blocked', 32),
      (3, 'csam', 'Error', 4),
      (4, 'minor', 'Scanned', 4),
      (5, 'minor', 'Blocked', 32),
      (6, 'csam', 'Blocked', 32);
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterAll(async () => {
  dbHandle.current = null;
  await db.close();
});

const queueIds = async (needsReview: 'csam' | 'minor') =>
  (await getImageReviewQueue({ needsReview, browsingLevel: ALL_LEVELS, limit: 50 })).items.map(
    (i) => ({ id: i.id, ingestion: i.ingestion })
  );

describe('the review-flag queue', () => {
  it('lists removed images beside live ones', async () => {
    expect(await queueIds('csam')).toEqual([
      { id: 6, ingestion: 'Blocked' },
      { id: 2, ingestion: 'Blocked' },
      { id: 1, ingestion: 'Scanned' },
    ]);
  });

  it('counts them in its badge', async () => {
    expect((await getImageReviewCounts()).csam).toBe(3);
  });
});

describe('every other review queue', () => {
  it('still lists only live images', async () => {
    expect(await queueIds('minor')).toEqual([{ id: 4, ingestion: 'Scanned' }]);
  });

  it('still counts only live images', async () => {
    expect((await getImageReviewCounts()).minor).toBe(1);
  });
});

// An owner's review request on a minor-flagged image.
describe('the "Owner asked for review" chip on the minor queue', () => {
  const asked = async () =>
    (
      await getImageReviewQueue({ needsReview: 'minor', browsingLevel: ALL_LEVELS, limit: 50 })
    ).items
      .filter((i) => i.ownerAskedReview)
      .map((i) => i.id);
  const logged = (activity: string, minutesAgo: number) =>
    db.exec(`INSERT INTO "ModActivity" ("userId", "entityType", "activity", "entityId", "createdAt")
      VALUES (7, 'image', '${activity}', 4, now() - interval '${minutesAgo} minutes')`);

  afterAll(() => db.exec(`DELETE FROM "ModActivity"`));

  it('shows on a request no moderator has ruled on since, and not after a ruling', async () => {
    expect(await asked()).toEqual([]);
    await logged('requestMinorReview', 30);
    expect(await asked()).toEqual([4]);
    await logged('minorQueueAccept', 20);
    expect(await asked()).toEqual([]);
    await logged('requestMinorReview', 10);
    expect(await asked()).toEqual([4]);
  });

  it("does not show on an owner request older than a moderator's own minor flag", async () => {
    await db.exec(`DELETE FROM "ModActivity"`);
    await logged('requestMinorReview', 30);
    expect(await asked()).toEqual([4]);
    await logged('minor:true', 20);
    expect(await asked()).toEqual([]);
  });

  it("shows on the owner's own minor flag, which also withdraws plain Accept until a ruling", async () => {
    await db.exec(`DELETE FROM "ModActivity"; UPDATE "Image" SET minor = TRUE WHERE id = 4`);
    const card = async () => {
      const item = (
        await getImageReviewQueue({ needsReview: 'minor', browsingLevel: ALL_LEVELS, limit: 50 })
      ).items.find((i) => i.id === 4);
      return { asked: item?.ownerAskedReview, selfFlagged: item?.ownerSelfFlagged };
    };
    const flagged = (by: string | null, minutesAgo: number) =>
      db.exec(`INSERT INTO "ModActivity" ("userId", "entityType", "activity", "entityId", "createdAt", "details")
        VALUES (7, 'image', 'minor:true', 4, now() - interval '${minutesAgo} minutes',
          ${by ? `'{"by": "${by}"}'` : 'NULL'})`);
    try {
      // A moderator's own minor:true is not the owner's word.
      await flagged(null, 40);
      expect(await card()).toEqual({ asked: false, selfFlagged: false });
      await flagged('owner', 30);
      expect(await card()).toEqual({ asked: true, selfFlagged: true });
      await logged('clearMinor', 20);
      expect(await card()).toEqual({ asked: false, selfFlagged: false });
    } finally {
      await db.exec(`UPDATE "Image" SET minor = FALSE WHERE id = 4`);
    }
  });
});
