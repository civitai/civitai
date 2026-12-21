import { TEXT_SCAN_HOLD_TABLE_SQL } from '../../../test/held-image-tables';
import type { PGlite } from '@electric-sql/pglite';
import { freshPglite } from '../../../test/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteDialect } from './abuse-detection-pglite.harness';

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
vi.mock('../image-moderation-effects', () => ({
  applyBlockSideEffects: vi.fn(async () => undefined),
  applyAcceptSideEffects: vi.fn(async () => undefined),
  applyVisibilitySideEffects: vi.fn(async () => undefined),
  refundAppealFee: vi.fn(async () => undefined),
  notifyAppealResolved: vi.fn(async () => undefined),
  notifyMinorReviewAnswered: vi.fn(async () => undefined),
  emailAppealResolution: vi.fn(async () => undefined),
  trackImageRestore: vi.fn(async () => undefined),
}));
vi.mock('../tags-on-image.service', () => ({
  upsertTagsOnImageNew: vi.fn(),
  disableMinorTagsAfterRuling: vi.fn(async () => undefined),
}));
vi.mock('../search-index', () => ({ syncSearchIndex: vi.fn() }));
// Covered in image-models-reindex.pglite.test.ts; this schema has no Post table.
vi.mock('../image-models-reindex', () => ({
  queueDocumentsForImageMinorChanges: vi.fn(async () => undefined),
}));

const { acceptImage, OwnerSelfFlaggedMinorError } = await import('../image-moderation.service');

const SCHEMA = `
CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Model');
CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
CREATE TABLE "User" ("id" INTEGER PRIMARY KEY, "deletedAt" TIMESTAMP(3));
CREATE DOMAIN "ImageIngestionStatus" AS TEXT;
${TEXT_SCAN_HOLD_TABLE_SQL}
CREATE TABLE "Image" (
  "id" INTEGER PRIMARY KEY,
  "needsReview" TEXT,
  "blockedFor" TEXT,
  "ingestion" TEXT,
  "metadata" JSONB,
  "pHash" BIGINT,
  "postId" INTEGER,
  "userId" INTEGER,
  "minor" BOOLEAN NOT NULL DEFAULT FALSE,
  "poi" BOOLEAN NOT NULL DEFAULT FALSE,
  "scannedAt" TIMESTAMP(3),
  "nsfwLevel" INTEGER NOT NULL DEFAULT 0,
  "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT FALSE,
  type TEXT NOT NULL DEFAULT 'image'
);
CREATE TABLE "ImageTagForReview" ("imageId" INTEGER, "tagId" INTEGER);
CREATE TABLE "JobQueue" ("type" TEXT, "entityType" TEXT, "entityId" INTEGER, "data" JSONB,
  PRIMARY KEY ("entityType", "entityId", "type"));
CREATE TABLE "Appeal" (
  "id" SERIAL PRIMARY KEY,
  "userId" INTEGER NOT NULL,
  "entityType" "EntityType" NOT NULL,
  "entityId" INTEGER NOT NULL,
  "status" "AppealStatus" NOT NULL DEFAULT 'Pending',
  "resolvedBy" INTEGER,
  "resolvedAt" TIMESTAMP(3),
  "resolvedMessage" TEXT,
  "resolvedReason" TEXT,
  "internalNotes" TEXT,
  "buzzTransactionId" TEXT,
  "entityRemovedAt" TIMESTAMP(3)
);
CREATE FUNCTION update_nsfw_levels_new(ids INTEGER[]) RETURNS VOID LANGUAGE SQL AS $$ SELECT $$;
-- Append-only, as in production: no unique key, so a repeated activity gets its own row.
CREATE TABLE "ModActivity" (
  "id" SERIAL PRIMARY KEY, "userId" INTEGER, "activity" TEXT NOT NULL, "entityType" TEXT,
  "entityId" INTEGER, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(), "details" JSONB
);
CREATE TABLE "Report" ("id" SERIAL PRIMARY KEY, "status" TEXT, "statusSetBy" INTEGER, "statusSetAt" TIMESTAMP(3));
CREATE TABLE "ModerationRule" ("id" INTEGER PRIMARY KEY, "action" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
CREATE TABLE "ModerationRuleVersion" ("ruleId" INTEGER, "action" TEXT);
`;

const MOD = 2;
const OWNER = 7;
const SELF_FLAGGED_R = 71; // R, in the minor queue because its owner flagged it
const SELF_FLAGGED_PG = 72; // PG, owner-flagged, in the minor queue for another reason
const SCAN_HIT_R = 73; // R, in the minor queue from the scan, no owner flag

let db: PGlite;

beforeAll(async () => {
  db = await freshPglite();
  await db.exec(SCHEMA);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

beforeEach(async () => {
  await db.exec(`TRUNCATE "Image", "Appeal", "ModActivity"`);
  await db.query(
    `INSERT INTO "Image" ("id", "userId", "needsReview", "ingestion", "minor", "nsfwLevel") VALUES
      ($1, ${OWNER}, 'minor', 'Scanned', TRUE, 4),
      ($2, ${OWNER}, 'minor', 'Scanned', TRUE, 1),
      ($3, ${OWNER}, 'minor', 'Scanned', TRUE, 4)`,
    [SELF_FLAGGED_R, SELF_FLAGGED_PG, SCAN_HIT_R]
  );
  await db.query(
    `INSERT INTO "ModActivity" ("userId", "activity", "entityType", "entityId", "details", "createdAt")
     SELECT ${OWNER}, 'minor:true', 'image', id, '{"by":"owner","queued":true}', now() - interval '1 hour'
     FROM unnest($1::int[]) id`,
    [[SELF_FLAGGED_R, SELF_FLAGGED_PG]]
  );
});

afterAll(async () => {
  dbHandle.current = null;
  await db.close();
});

const imageOf = async (imageId: number) =>
  (
    await db.query<{ minor: boolean; needsReview: string | null }>(
      `SELECT "minor", "needsReview" FROM "Image" WHERE "id" = $1`,
      [imageId]
    )
  ).rows[0];

const accept = (imageId: number, removeMinorFlag?: boolean) =>
  acceptImage({
    csamReview: true,
    imageId,
    userId: MOD,
    removeMinorFlag,
    shownNeedsReview: 'minor',
  });

// An owner who said their own R image shows a minor is not overruled by a plain Accept, which would
// clear the flag at that rating without the reviewer deciding it. Do not relax this to a warning.
describe("a plain Accept on the owner's own minor flag", () => {
  it('is refused on an R image, which stays flagged in the queue', async () => {
    await expect(accept(SELF_FLAGGED_R)).rejects.toBeInstanceOf(OwnerSelfFlaggedMinorError);
    expect(await imageOf(SELF_FLAGGED_R)).toEqual({ minor: true, needsReview: 'minor' });
  });

  it('gives way to "Accept, not a minor (clears flag)", logged as the clear ruling', async () => {
    await accept(SELF_FLAGGED_R, true);
    expect(await imageOf(SELF_FLAGGED_R)).toEqual({ minor: false, needsReview: null });
    const { rows } = await db.query<{ activity: string }>(
      `SELECT activity FROM "ModActivity" WHERE "entityId" = $1 AND "userId" = $2`,
      [SELF_FLAGGED_R, MOD]
    );
    expect(rows.map((r) => r.activity)).toContain('clearMinor');
  });

  it('is refused no longer once a moderator has cleared the flag since', async () => {
    await db.exec(`INSERT INTO "ModActivity" ("userId", "activity", "entityType", "entityId")
      VALUES (${MOD}, 'clearMinor', 'image', ${SELF_FLAGGED_R})`);
    await accept(SELF_FLAGGED_R);
    expect(await imageOf(SELF_FLAGGED_R)).toEqual({ minor: false, needsReview: null });
  });

  // A kept accept (at PG, before the image was rated R) upheld the flag: it releases nothing.
  it('stays refused after an earlier accept that kept the flag', async () => {
    await db.exec(`INSERT INTO "ModActivity" ("userId", "activity", "entityType", "entityId")
      VALUES (${MOD}, 'minorQueueAccept', 'image', ${SELF_FLAGGED_R})`);
    await expect(accept(SELF_FLAGGED_R)).rejects.toBeInstanceOf(OwnerSelfFlaggedMinorError);
    expect(await imageOf(SELF_FLAGGED_R)).toEqual({ minor: true, needsReview: 'minor' });
  });

  // A moderator's minor:true affirms the flag (the queue's set-flag correction, a bulk confirm); it
  // is not a decision to let a plain Accept clear it. It still counts for the cooldown and the chip.
  it("stays refused after a moderator's own minor:true", async () => {
    await db.exec(`INSERT INTO "ModActivity" ("userId", "activity", "entityType", "entityId")
      VALUES (${MOD}, 'minor:true', 'image', ${SELF_FLAGGED_R})`);
    await expect(accept(SELF_FLAGGED_R)).rejects.toBeInstanceOf(OwnerSelfFlaggedMinorError);
    expect(await imageOf(SELF_FLAGGED_R)).toEqual({ minor: true, needsReview: 'minor' });
  });

  it("is refused no longer after a moderator's own minor:false", async () => {
    await db.exec(`INSERT INTO "ModActivity" ("userId", "activity", "entityType", "entityId")
      VALUES (${MOD}, 'minor:false', 'image', ${SELF_FLAGGED_R})`);
    await accept(SELF_FLAGGED_R);
    expect(await imageOf(SELF_FLAGGED_R)).toEqual({ minor: false, needsReview: null });
  });

  it('still accepts a PG image, which keeps the flag', async () => {
    await accept(SELF_FLAGGED_PG);
    expect(await imageOf(SELF_FLAGGED_PG)).toEqual({ minor: true, needsReview: null });
  });

  it('still accepts a scan hit with no owner flag, clearing it at R as before', async () => {
    await accept(SCAN_HIT_R);
    expect(await imageOf(SCAN_HIT_R)).toEqual({ minor: false, needsReview: null });
  });
});
