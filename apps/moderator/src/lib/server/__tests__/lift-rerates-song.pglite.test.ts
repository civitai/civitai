import { TEXT_SCAN_HOLD_TABLE_SQL } from '../../../test/held-image-tables';
import type { PGlite } from '@electric-sql/pglite';
import { freshPglite } from '../../../test/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ThumbnailCache from '../thumbnail-cache';
import { pgliteDialect } from './abuse-detection-pglite.harness';

/**
 * A lift resets a blocked song to level 0, and only the main app's song rating can rate it again:
 * the moderator app asks for it once the lift has committed, and never fails the lift over it.
 */

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle, callModEndpoint } = vi.hoisted(() => ({
  dbHandle: { current: null as unknown },
  callModEndpoint: vi.fn(),
}));

vi.mock('../user-actions.service', () => ({ callModEndpoint }));
vi.mock('../axiom', () => ({ logToAxiom: vi.fn(), logAxiomError: vi.fn() }));
vi.mock('../removal-hold', () => ({
  holdRemovals: vi.fn(async (requests: { imageId: number }[]) => ({
    held: [],
    proceed: requests.map((r) => r.imageId),
  })),
}));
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
vi.mock('../image-moderation-effects', () => ({
  applyBlockSideEffects: vi.fn(async () => undefined),
  applyAcceptSideEffects: vi.fn(async () => undefined),
  applyVisibilitySideEffects: vi.fn(async () => undefined),
  refundAppealFee: vi.fn(async () => undefined),
  notifyAppealResolved: vi.fn(async () => undefined),
  emailAppealResolution: vi.fn(async () => undefined),
  trackImageRestore: vi.fn(async () => undefined),
}));
vi.mock('../thumbnail-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof ThumbnailCache>()),
  invalidateThumbnails: vi.fn(async () => undefined),
}));
vi.mock('../tags-on-image.service', () => ({ upsertTagsOnImageNew: vi.fn() }));
vi.mock('../mod-activity', () => ({
  recordModActivity: vi.fn(async () => undefined),
  insertModActivityBatch: vi.fn(async () => undefined),
}));
vi.mock('../search-index', () => ({ syncSearchIndex: vi.fn() }));
vi.mock('../image-models-reindex', () => ({
  queueDocumentsForImageMinorChanges: vi.fn(async () => undefined),
}));
vi.mock('../article-cover-reindex', () => ({
  queueArticlesForCoverImages: vi.fn(async () => undefined),
}));

const { acceptImage } = await import('../image-moderation.service');

const SCHEMA = `
CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Model');
CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
CREATE DOMAIN "ImageIngestionStatus" AS TEXT;
${TEXT_SCAN_HOLD_TABLE_SQL}
CREATE TABLE "ModerationRule" ("id" INTEGER PRIMARY KEY, "action" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
CREATE TABLE "ModerationRuleVersion" ("ruleId" INTEGER, "action" TEXT);
CREATE TABLE "Image" (
  "id" INTEGER PRIMARY KEY, "type" TEXT, "needsReview" TEXT, "blockedFor" TEXT, "ingestion" TEXT,
  "metadata" JSONB, "pHash" BIGINT, "postId" INTEGER, "userId" INTEGER, "updatedAt" TIMESTAMP(3),
  "nsfwLevel" INTEGER NOT NULL DEFAULT 0, "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT FALSE,
  "minor" BOOLEAN NOT NULL DEFAULT FALSE, "scannedAt" TIMESTAMP(3), "scanJobs" JSONB
);
CREATE TABLE "ImageTagForReview" ("imageId" INTEGER, "tagId" INTEGER);
CREATE TABLE "JobQueue" ("type" TEXT, "entityType" TEXT, "entityId" INTEGER, "data" JSONB,
  PRIMARY KEY ("entityType", "entityId", "type"));
CREATE TABLE "TagsOnImageDetails" ("imageId" INTEGER, "disabled" BOOLEAN);
CREATE TABLE "Appeal" (
  "id" SERIAL PRIMARY KEY, "userId" INTEGER NOT NULL, "entityType" "EntityType" NOT NULL,
  "entityId" INTEGER NOT NULL, "status" "AppealStatus" NOT NULL DEFAULT 'Pending', "resolvedBy" INTEGER,
  "resolvedAt" TIMESTAMP(3), "resolvedMessage" TEXT, "resolvedReason" TEXT, "internalNotes" TEXT,
  "buzzTransactionId" TEXT, "entityRemovedAt" TIMESTAMP(3)
);
CREATE TABLE "User" ("id" INTEGER PRIMARY KEY, "deletedAt" TIMESTAMP(3), "bannedAt" TIMESTAMP(3), "email" TEXT, "username" TEXT);
CREATE FUNCTION update_nsfw_levels_new(ids INTEGER[]) RETURNS VOID LANGUAGE SQL AS $$ SELECT $$;
CREATE TYPE "CsamQueueSetAsideOutcome" AS ENUM ('AfterReport', 'Dismissed');
CREATE TABLE "CsamQueueSetAside" (
  "imageId" INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL, "outcome" "CsamQueueSetAsideOutcome" NOT NULL,
  "csamReportId" INTEGER, "moderatorId" INTEGER NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "ModActivity" (
  "id" SERIAL PRIMARY KEY, "userId" INTEGER, "activity" TEXT NOT NULL, "entityType" TEXT,
  "entityId" INTEGER, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(), "details" JSONB
);
`;

const SONG = 1;
const IMAGE = 2;

let db: PGlite;

beforeAll(async () => {
  db = await freshPglite();
  await db.exec(SCHEMA);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
  await db.query(`INSERT INTO "User" ("id") VALUES (7)`);
});

afterAll(async () => {
  dbHandle.current = null;
  await db.close();
});

beforeEach(async () => {
  callModEndpoint.mockReset();
  callModEndpoint.mockResolvedValue({ ok: true, body: {} });
  await db.exec(`DELETE FROM "Image"; DELETE FROM "ModActivity"`);
  // Both removed by a moderator, as a ToS block leaves them, with the block's own review row.
  await db.query(
    `INSERT INTO "Image" ("id", "type", "userId", "ingestion", "blockedFor", "nsfwLevel", "nsfwLevelLocked")
     VALUES (${SONG}, 'audio', 7, 'Blocked', 'moderated', 32, TRUE),
            (${IMAGE}, 'image', 7, 'Blocked', 'moderated', 32, TRUE)`
  );
  await db.query(
    `INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId")
     VALUES (2, 'review', 'image', ${SONG}), (2, 'review', 'image', ${IMAGE})`
  );
});

const lift = (imageId: number) =>
  acceptImage({ csamReview: true, imageId, userId: 2, restoreRemoved: true });

async function row(id: number) {
  const { rows } = await db.query<{ ingestion: string; nsfwLevel: number }>(
    `SELECT ingestion, "nsfwLevel" FROM "Image" WHERE id = $1`,
    [id]
  );
  return rows[0];
}

describe('lifting a block re-rates a song', () => {
  it('asks the main app to re-rate a restored song', async () => {
    await lift(SONG);
    expect(await row(SONG)).toEqual({ ingestion: 'Scanned', nsfwLevel: 0 });
    expect(callModEndpoint).toHaveBeenCalledExactlyOnceWith(
      'image/rerate-song',
      { songId: SONG },
      expect.any(String)
    );
  });

  it('does not ask for an image that is not a song', async () => {
    await lift(IMAGE);
    expect(await row(IMAGE)).toMatchObject({ ingestion: 'Scanned' });
    expect(callModEndpoint).not.toHaveBeenCalled();
  });

  it('still lifts the song when the re-rate call throws', async () => {
    callModEndpoint.mockRejectedValue(new Error('fetch failed'));
    await lift(SONG);
    expect(await row(SONG)).toEqual({ ingestion: 'Scanned', nsfwLevel: 0 });
    expect(callModEndpoint).toHaveBeenCalledOnce();
  });

  it('still lifts the song when the main app refuses the re-rate', async () => {
    callModEndpoint.mockResolvedValue({ ok: false, error: 'Re-rate song returned 503.' });
    await lift(SONG);
    expect(await row(SONG)).toEqual({ ingestion: 'Scanned', nsfwLevel: 0 });
  });
});
