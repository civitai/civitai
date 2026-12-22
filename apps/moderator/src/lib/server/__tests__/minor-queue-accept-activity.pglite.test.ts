import { TEXT_SCAN_HOLD_TABLE_SQL } from '../../../test/held-image-tables';
import type { PGlite } from '@electric-sql/pglite';
import { freshPglite } from '../../../test/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { minorKeptSql, minorRuledSql } from '@civitai/shared/minor-review-activity';
import { rulingSql } from '../../../../../event-engine/src/vector-sync/review-set/predicate';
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

const { acceptCsamReviewedImage, acceptImage } = await import('../image-moderation.service');
const { getYouToday } = await import('../moderation-board.service');
const { notifyMinorReviewAnswered } = await import('../image-moderation-effects');

const SCHEMA = `
CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Model');
CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
CREATE TABLE "User" ("id" INTEGER PRIMARY KEY, "deletedAt" TIMESTAMP(3));
CREATE DOMAIN "ImageIngestionStatus" AS TEXT;
${TEXT_SCAN_HOLD_TABLE_SQL}
CREATE TABLE IF NOT EXISTS "ModerationRule" ("id" INTEGER PRIMARY KEY, "action" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
CREATE TABLE IF NOT EXISTS "ModerationRuleVersion" (id SERIAL PRIMARY KEY, "ruleId" INTEGER NOT NULL, action TEXT NOT NULL);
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
`;

const MOD = 2;
const MINOR_R = 61; // minor queue, minor flagged, R-rated
const MINOR_PG = 62; // minor queue, minor flagged, PG
const MINOR_UNFLAGGED = 63; // minor queue, minor already false
const TAG_QUEUE = 64; // another queue, minor flagged
const CSAM_QUEUE = 65;
const UNFLAGGED = 66; // in no queue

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
      ($1, 7, 'minor', 'Scanned', TRUE, 4),
      ($2, 7, 'minor', 'Scanned', TRUE, 1),
      ($3, 7, 'minor', 'Scanned', FALSE, 1),
      ($4, 7, 'tag', 'Scanned', TRUE, 1),
      ($5, 7, 'csam', 'Scanned', FALSE, 1),
      ($6, 7, NULL, 'Scanned', FALSE, 1)`,
    [MINOR_R, MINOR_PG, MINOR_UNFLAGGED, TAG_QUEUE, CSAM_QUEUE, UNFLAGGED]
  );
});

afterAll(async () => {
  dbHandle.current = null;
  await db.close();
});

const activitiesFor = async (imageId: number) =>
  (
    await db.query<{ activity: string; userId: number; entityType: string }>(
      `SELECT "activity", "userId", "entityType" FROM "ModActivity" WHERE "entityId" = $1 ORDER BY "id"`,
      [imageId]
    )
  ).rows;

const rulingDetails = async (imageId: number) =>
  (
    await db.query<{ details: unknown }>(
      `SELECT "details" FROM "ModActivity" WHERE "entityId" = $1 AND "activity" = 'minorQueueAccept'`,
      [imageId]
    )
  ).rows[0]?.details;

const minorOf = async (imageId: number) =>
  (await db.query<{ minor: boolean }>(`SELECT "minor" FROM "Image" WHERE "id" = $1`, [imageId]))
    .rows[0].minor;

describe('acceptImage: minor-queue activity', () => {
  it('logs clearMinor when "Accept, not a minor (clears flag)" lifts the flag', async () => {
    await acceptImage({ csamReview: true, imageId: MINOR_PG, userId: MOD, removeMinorFlag: true });

    expect(await minorOf(MINOR_PG)).toBe(false);
    expect(await activitiesFor(MINOR_PG)).toEqual([
      { activity: 'clearMinor', userId: MOD, entityType: 'image' },
      { activity: 'review', userId: MOD, entityType: 'image' },
    ]);
  });

  it('logs clearMinor when a plain accept on an R-rated image lifts the flag', async () => {
    await acceptImage({ csamReview: true, imageId: MINOR_R, userId: MOD });

    expect(await minorOf(MINOR_R)).toBe(false);
    expect((await activitiesFor(MINOR_R)).map((r) => r.activity)).toEqual(['clearMinor', 'review']);
  });

  it('logs minorQueueAccept when a plain accept leaves the flag on', async () => {
    await acceptImage({ csamReview: true, imageId: MINOR_PG, userId: MOD });

    expect(await minorOf(MINOR_PG)).toBe(true);
    expect((await activitiesFor(MINOR_PG)).map((r) => r.activity)).toEqual([
      'minorQueueAccept',
      'review',
    ]);
  });

  it('logs minorQueueAccept, not clearMinor, when there was no flag to lift', async () => {
    await acceptImage({
      csamReview: true,
      imageId: MINOR_UNFLAGGED,
      userId: MOD,
      removeMinorFlag: true,
    });

    expect((await activitiesFor(MINOR_UNFLAGGED)).map((r) => r.activity)).toEqual([
      'minorQueueAccept',
      'review',
    ]);
    // The flag is off after it, so a model lift does not read this accept as a kept flag.
    expect(await rulingDetails(MINOR_UNFLAGGED)).toEqual({ minor: false });
  });

  it('records that a plain accept left the flag on', async () => {
    await acceptImage({ csamReview: true, imageId: MINOR_PG, userId: MOD });
    expect(await rulingDetails(MINOR_PG)).toEqual({ minor: true });
  });

  // Decision: the accept and its minor ruling row commit together, so an owner's flag that waited on
  // the row lock is stamped after the ruling and is never read as released by it. Do not move the
  // row back to a write after the accept.
  it('leaves the image in the minor queue when its ruling row cannot be written', async () => {
    await db.exec(`
      CREATE OR REPLACE FUNCTION refuse_minor_ruling() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'minor ruling refused'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse_minor_ruling BEFORE INSERT ON "ModActivity"
        FOR EACH ROW WHEN (NEW.activity IN ('clearMinor', 'minorQueueAccept'))
        EXECUTE FUNCTION refuse_minor_ruling();
    `);
    try {
      await expect(
        acceptImage({ csamReview: true, imageId: MINOR_PG, userId: MOD, removeMinorFlag: true })
      ).rejects.toThrow('minor ruling refused');
    } finally {
      await db.exec(`DROP TRIGGER IF EXISTS refuse_minor_ruling ON "ModActivity"`);
    }
    const { rows } = await db.query<{ minor: boolean; needsReview: string | null }>(
      `SELECT "minor", "needsReview" FROM "Image" WHERE "id" = $1`,
      [MINOR_PG]
    );
    expect(rows[0]).toEqual({ minor: true, needsReview: 'minor' });
    expect(await activitiesFor(MINOR_PG)).toEqual([]);
  });

  it('logs only review for an accept from another queue', async () => {
    await acceptImage({ csamReview: true, imageId: TAG_QUEUE, userId: MOD, removeMinorFlag: true });

    expect(await minorOf(TAG_QUEUE)).toBe(true);
    expect((await activitiesFor(TAG_QUEUE)).map((r) => r.activity)).toEqual(['review']);
  });
});

describe('the accept row: where it came from and the flag it cleared', () => {
  const reviewRow = async (imageId: number) =>
    (
      await db.query<{ details: unknown }>(
        `SELECT "details" FROM "ModActivity" WHERE "entityId" = $1 AND "activity" = 'review'`,
        [imageId]
      )
    ).rows;

  it('logs the CSAM queue and its flag', async () => {
    await acceptCsamReviewedImage({
      csamReview: true,
      imageId: CSAM_QUEUE,
      userId: MOD,
      releasedFrom: 'csam',
    });
    expect(await reviewRow(CSAM_QUEUE)).toEqual([
      { details: { releasedFrom: 'csam', clearedFlag: 'csam' } },
    ]);
  });

  it("logs another queue's own, the flag read from the row and not from the queue", async () => {
    await acceptImage({
      csamReview: true,
      imageId: TAG_QUEUE,
      userId: MOD,
      releasedFrom: 'reports',
    });
    expect(await reviewRow(TAG_QUEUE)).toEqual([
      { details: { releasedFrom: 'reports', clearedFlag: 'tag' } },
    ]);
  });

  it('logs no cleared flag for an image that had none', async () => {
    await acceptImage({ csamReview: true, imageId: UNFLAGGED, userId: MOD });
    expect(await reviewRow(UNFLAGGED)).toEqual([
      { details: { releasedFrom: null, clearedFlag: null } },
    ]);
  });

  // The minor queue's ruling is the row written beside `review`. Were `review` a ruling too, it would
  // be the newest one, and would replace a clear.
  it('leaves the minor-queue ruling readers with the one ruling row', async () => {
    await acceptImage({
      csamReview: true,
      imageId: MINOR_PG,
      userId: MOD,
      removeMinorFlag: true,
      releasedFrom: 'minor',
    });
    const read = async (where: string) =>
      (
        await db.query<{ activity: string }>(
          `SELECT ma.activity FROM "ModActivity" ma WHERE ma."entityId" = $1 AND ${where}`,
          [MINOR_PG]
        )
      ).rows.map((r) => r.activity);
    expect(await read(minorRuledSql('ma'))).toEqual(['clearMinor']);
    expect(await read(rulingSql('ma'))).toEqual(['clearMinor']);
    expect(await read(minorKeptSql('ma'))).toEqual([]);
    expect(await reviewRow(MINOR_PG)).toEqual([
      { details: { releasedFrom: 'minor', clearedFlag: 'minor' } },
    ]);
  });

  it('leaves the accept done when the row cannot be written', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await db.exec(`
      CREATE OR REPLACE FUNCTION refuse_review() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'review refused'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse_review BEFORE INSERT ON "ModActivity"
        FOR EACH ROW WHEN (NEW.activity = 'review') EXECUTE FUNCTION refuse_review();
    `);
    try {
      await acceptCsamReviewedImage({
        csamReview: true,
        imageId: CSAM_QUEUE,
        userId: MOD,
        releasedFrom: 'csam',
      });
      expect(logged).toHaveBeenCalledWith(
        '[mod-activity] failed to record',
        expect.objectContaining({ entityId: CSAM_QUEUE })
      );
    } finally {
      await db.exec(`DROP TRIGGER IF EXISTS refuse_review ON "ModActivity"`);
      logged.mockRestore();
    }
    const { rows } = await db.query(`SELECT "needsReview" FROM "Image" WHERE "id" = $1`, [
      CSAM_QUEUE,
    ]);
    expect(rows).toEqual([{ needsReview: null }]);
    expect(await reviewRow(CSAM_QUEUE)).toEqual([]);
  });
});

describe("acceptImage: the owner's notice when it answers their review request", () => {
  const OWNER = 7;
  const requestReview = (imageId: number, ago = '1 hour') =>
    db.query(
      `INSERT INTO "ModActivity" ("userId", "activity", "entityType", "entityId", "createdAt", "details")
       VALUES ($1, 'requestMinorReview', 'image', $2, now() - $3::interval, '{"by":"owner"}')`,
      [OWNER, imageId, ago]
    );
  const notices = () => vi.mocked(notifyMinorReviewAnswered).mock.calls.map(([n]) => n);

  beforeEach(() => vi.mocked(notifyMinorReviewAnswered).mockClear());

  it('tells the owner once that the flag was kept when a plain accept upholds it', async () => {
    await requestReview(MINOR_PG);
    await acceptImage({ csamReview: true, imageId: MINOR_PG, userId: MOD });

    expect(notices()).toEqual([
      { imageId: MINOR_PG, ownerId: OWNER, kept: true, ruledAt: expect.any(Date) },
    ]);
  });

  it('sends nothing for the same accept with no request', async () => {
    await acceptImage({ csamReview: true, imageId: MINOR_PG, userId: MOD });

    expect(await rulingDetails(MINOR_PG)).toEqual({ minor: true });
    expect(notices()).toEqual([]);
  });

  it('sends nothing for a request a moderator already ruled on', async () => {
    await requestReview(MINOR_PG, '2 hours');
    await db.query(
      `INSERT INTO "ModActivity" ("userId", "activity", "entityType", "entityId", "createdAt", "details")
       VALUES ($1, 'minorQueueAccept', 'image', $2, now() - interval '1 hour', '{"minor":true}')`,
      [MOD, MINOR_PG]
    );
    await acceptImage({ csamReview: true, imageId: MINOR_PG, userId: MOD });

    expect(notices()).toEqual([]);
  });

  it('tells the owner the flag was removed when a plain accept at R clears it', async () => {
    await requestReview(MINOR_R);
    await acceptImage({ csamReview: true, imageId: MINOR_R, userId: MOD });

    expect(notices()).toEqual([
      { imageId: MINOR_R, ownerId: OWNER, kept: false, ruledAt: expect.any(Date) },
    ]);
  });

  it('tells the owner the flag was removed by "Accept, not a minor (clears flag)"', async () => {
    await requestReview(MINOR_PG);
    await acceptImage({ csamReview: true, imageId: MINOR_PG, userId: MOD, removeMinorFlag: true });

    expect(notices()).toEqual([
      { imageId: MINOR_PG, ownerId: OWNER, kept: false, ruledAt: expect.any(Date) },
    ]);
  });
});

describe('getYouToday', () => {
  it('counts the accept and not the companion row written beside it', async () => {
    await acceptImage({ csamReview: true, imageId: MINOR_PG, userId: MOD, removeMinorFlag: true });
    await acceptImage({ csamReview: true, imageId: MINOR_UNFLAGGED, userId: MOD });
    await acceptImage({ csamReview: true, imageId: TAG_QUEUE, userId: MOD });

    expect((await getYouToday(MOD)).actions).toBe(3);
  });

  it("does not count a ruling's minor tag disable as a second action", async () => {
    await acceptImage({ csamReview: true, imageId: MINOR_PG, userId: MOD, removeMinorFlag: true });
    await db.query(
      `INSERT INTO "ModActivity" ("userId", "entityType", "entityId", activity) VALUES ($1, 'image', $2, 'minorTagsDisabled')`,
      [MOD, MINOR_PG]
    );

    expect((await getYouToday(MOD)).actions).toBe(1);
  });
});
