import type { PGlite } from '@electric-sql/pglite';
import { freshPglite } from '../../../test/pglite';
import {
  DEFERRED_BLOCK_EFFECT_TABLE_SQL,
  SET_ASIDE_TABLE_SQL,
  TEXT_SCAN_HOLD_TABLE_SQL,
} from '../../../test/held-image-tables';
import type { DB } from '@civitai/db-schema/kysely';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Effects from '../image-moderation-effects';
import type * as ThumbnailCache from '../thumbnail-cache';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

const { dbHandle, chQuery, chInsert, callModEndpoint } = vi.hoisted(() => ({
  dbHandle: { current: null as unknown },
  chQuery: vi.fn(),
  chInsert: vi.fn(async () => undefined),
  callModEndpoint: vi.fn(async () => ({ ok: true, body: {} })),
}));

// The main app's song re-rate, over HTTP with the moderator's session.
vi.mock('../user-actions.service', () => ({ callModEndpoint }));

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
vi.mock('../image-moderation-effects', async (importOriginal) => ({
  ...(await importOriginal<typeof Effects>()),
  refundAppealFee: vi.fn(async () => undefined),
  notifyAppealResolved: vi.fn(async () => undefined),
  emailAppealResolution: vi.fn(async () => undefined),
  applyVisibilitySideEffects: vi.fn(async () => undefined),
  notifyImageRuleBlocked: vi.fn(async () => undefined),
}));
// Writes the row for real: whether an image was reviewed before decides whether it is rescanned.
vi.mock('../mod-activity', () => ({
  recordModActivity: vi.fn(
    async (input: { entityType: string | null; entityId: number | null; activity: string }) => {
      await (dbHandle.current as Kysely<DB>)
        .insertInto('ModActivity')
        .values({
          entityType: input.entityType,
          entityId: input.entityId,
          activity: input.activity,
        })
        .execute();
    }
  ),
  insertModActivityBatch: vi.fn(
    async (
      db: Kysely<DB>,
      input: { entityType: string | null; entityIds: readonly number[]; activity: string }
    ) => {
      await db
        .insertInto('ModActivity')
        .values(
          input.entityIds.map((entityId) => ({
            entityType: input.entityType,
            entityId,
            activity: input.activity,
          }))
        )
        .execute();
    }
  ),
}));
// Disabling review tags writes TagsOnImageNew and recomputes; the recompute here is the stand-in's.
vi.mock('../tags-on-image.service', () => ({
  upsertTagsOnImageNew: vi.fn(
    async (rows: { imageId: number }[]) => new Set(rows.map((row) => row.imageId))
  ),
  disableMinorTagsAfterRuling: vi.fn(async () => undefined),
}));
vi.mock('../search-index', () => ({ syncSearchIndex: vi.fn() }));
vi.mock('../cache', () => ({ bustCachedObject: vi.fn(async () => undefined) }));
vi.mock('../image-models-reindex', () => ({
  queueDocumentsForImageMinorChanges: vi.fn(async () => undefined),
}));
vi.mock('../thumbnail-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof ThumbnailCache>()),
  invalidateThumbnails: vi.fn(async () => undefined),
}));
vi.mock('../clickhouse', () => ({ getClickhouse: () => ({ query: chQuery, insert: chInsert }) }));

const {
  acceptImage,
  acceptCsamReviewedImage,
  resolveImageAppeal,
  AppealRestoreRefusedError,
  AppealRuleBlockedError,
  APPEAL_RULE_BLOCKED,
} = await import('../image-moderation.service');
const { APPEAL_REOPENED_RULE_BLOCKED_ACTIVITY } = await import('@civitai/shared/rule-hold-review');
const { updateImageNsfwLevel } = await import('../image-nsfw-level');
const { resolveIngestionError, rescanStuckImages } = await import('../ingestion.service');
const { WithheldImageError } = await import('../withheld-write');
const { refundAppealFee, notifyAppealResolved, notifyImageRuleBlocked } = await import(
  '../image-moderation-effects'
);
const { queueDocumentsForImageMinorChanges } = await import('../image-models-reindex');
const { syncSearchIndex } = await import('../search-index');

// The stand-in keeps the real function's skip of nsfwLevelLocked rows; without it the reset assertions pass vacuously.
const SCHEMA = `
-- The real enum, so a write that does not cast to it fails here as it would in production.
CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
CREATE TABLE IF NOT EXISTS "ModerationRule" ("id" INTEGER PRIMARY KEY, "action" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
CREATE TABLE IF NOT EXISTS "ModerationRuleVersion" (id SERIAL PRIMARY KEY, "ruleId" INTEGER NOT NULL, action TEXT NOT NULL);
CREATE TABLE "Image" (
  "id" INTEGER PRIMARY KEY,
  "type" TEXT NOT NULL DEFAULT 'image',
  "userId" INTEGER,
  "needsReview" TEXT,
  "blockedFor" TEXT,
  "ingestion" "ImageIngestionStatus",
  "metadata" JSONB,
  "pHash" BIGINT,
  "postId" INTEGER,
  "nsfwLevel" INTEGER NOT NULL DEFAULT 0,
  "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT FALSE,
  "scanJobs" JSONB
);
${SET_ASIDE_TABLE_SQL}
${TEXT_SCAN_HOLD_TABLE_SQL}
${DEFERRED_BLOCK_EFFECT_TABLE_SQL}
CREATE TABLE "ImageTagForReview" ("imageId" INTEGER, "tagId" INTEGER);
CREATE TABLE "TagsOnImageDetails" ("imageId" INTEGER, "tagId" INTEGER, "disabled" BOOLEAN);
CREATE TABLE "ModActivity" (id SERIAL PRIMARY KEY, "userId" INTEGER, "entityType" TEXT, "entityId" INTEGER, "activity" TEXT,
  "details" JSONB, "createdAt" TIMESTAMP NOT NULL DEFAULT now());
CREATE TABLE "JobQueue" ("type" TEXT, "entityType" TEXT, "entityId" INTEGER, "data" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
  PRIMARY KEY ("entityType", "entityId", "type"));
CREATE TABLE "User" ("id" INTEGER PRIMARY KEY, "email" TEXT, "username" TEXT, "deletedAt" TIMESTAMP(3));
CREATE TABLE "Appeal" (
  "id" SERIAL PRIMARY KEY,
  "userId" INTEGER NOT NULL,
  "entityType" TEXT NOT NULL,
  "entityId" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'Pending',
  "resolvedBy" INTEGER,
  "resolvedAt" TIMESTAMP(3),
  "resolvedMessage" TEXT,
  "resolvedReason" TEXT,
  "internalNotes" TEXT,
  "buzzTransactionId" TEXT,
  "entityRemovedAt" TIMESTAMP(3)
);
CREATE FUNCTION update_nsfw_levels_new(ids INTEGER[]) RETURNS VOID LANGUAGE SQL AS $$
  UPDATE "Image" SET "nsfwLevel" = 1
  WHERE id = ANY(ids) AND NOT "nsfwLevelLocked" AND "ingestion" = 'Scanned' AND "blockedFor" IS NULL;
$$;
`;

const IMAGE_ID = 41;
const PHASH = '1234567890';

let db: PGlite;

beforeEach(async () => {
  chQuery.mockReset();
  // The CSAM-entry lookup finds none; the live-row read finds the TOS entry.
  chQuery.mockImplementation(async ({ query }: { query: string }) => ({
    json: async () => (query.includes("= 'CSAM'") ? [] : [{ hash: PHASH, reason: 'TOS' }]),
  }));
  chInsert.mockClear();
  db = await freshPglite();
  await db.exec(SCHEMA);
  await db.query(
    `INSERT INTO "Image" ("id", "needsReview", "blockedFor", "ingestion", "pHash", "nsfwLevel", "nsfwLevelLocked")
     VALUES ($1, 'appeal', 'moderated', 'Blocked', $2, 32, TRUE)`,
    [IMAGE_ID, PHASH]
  );
  await db.query(
    `INSERT INTO "Appeal" ("userId", "entityType", "entityId") VALUES (7, 'Image', $1)`,
    [IMAGE_ID]
  );
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterEach(async () => {
  dbHandle.current = null;
  await db.close();
});

const imageRow = async () =>
  (
    await db.query<{ ingestion: string; nsfwLevel: number; nsfwLevelLocked: boolean }>(
      `SELECT "ingestion", "nsfwLevel", "nsfwLevelLocked" FROM "Image" WHERE "id" = $1`,
      [IMAGE_ID]
    )
  ).rows[0];

const unblocklisted = () =>
  chInsert.mock.calls.flatMap(
    (args) => ((args as unknown[])[0] as { values: { hash: string; disabled?: boolean }[] }).values
  );

const approve = () =>
  resolveImageAppeal({
    csamReview: true,
    imageId: IMAGE_ID,
    status: 'Approved',
    resolvedReason: 'misclassified',
    userId: 2,
  });

// A lifted song's level 0 is rated again only by the main app's song rating (PR #11931).
describe('approving an appeal on a blocked song', () => {
  it('asks the main app to re-rate the restored song', async () => {
    await db.query(`UPDATE "Image" SET "type" = 'audio' WHERE "id" = $1`, [IMAGE_ID]);
    // The block's own review row, which keeps the lift from rescanning it.
    await db.query(
      `INSERT INTO "ModActivity" ("entityType", "entityId", "activity") VALUES ('image', $1, 'review')`,
      [IMAGE_ID]
    );
    callModEndpoint.mockClear();

    await approve();

    expect(await imageRow()).toMatchObject({ ingestion: 'Scanned' });
    expect(callModEndpoint).toHaveBeenCalledExactlyOnceWith(
      'image/rerate-song',
      { songId: IMAGE_ID },
      expect.any(String)
    );
  });

  it('asks for no re-rate of an image that is not a song', async () => {
    callModEndpoint.mockClear();
    await approve();
    expect(callModEndpoint).not.toHaveBeenCalled();
  });
});

describe('approving an appeal on a rating-locked Blocked image', () => {
  it('resets the Blocked level so the recompute restores the real one', async () => {
    await approve();

    expect(await imageRow()).toEqual({
      ingestion: 'Scanned',
      nsfwLevel: 1,
      nsfwLevelLocked: false,
    });
  });

  it('takes the pHash off the blocklist', async () => {
    await approve();

    expect(unblocklisted()).toEqual([{ hash: PHASH, reason: 'TOS', disabled: true }]);
  });

  it('still refunds and notifies when the blocklist check fails, leaving the entry in place', async () => {
    chQuery.mockImplementation(async ({ query }: { query: string }) => {
      if (query.includes("= 'CSAM'")) throw new Error('Socket hang up');
      return { json: async () => [{ hash: PHASH, reason: 'TOS' }] };
    });
    vi.mocked(refundAppealFee).mockClear();
    vi.mocked(notifyAppealResolved).mockClear();

    await expect(approve()).resolves.toBeDefined();

    expect(unblocklisted()).toEqual([]);
    expect(refundAppealFee).toHaveBeenCalledTimes(1);
    expect(notifyAppealResolved).toHaveBeenCalledTimes(1);
  });

  it('restores the same row acceptImage does', async () => {
    await acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 });
    const accepted = await imageRow();
    await db.query(
      `UPDATE "Image" SET "needsReview" = 'appeal', "blockedFor" = 'moderated', "ingestion" = 'Blocked',
         "nsfwLevel" = 32, "nsfwLevelLocked" = TRUE WHERE "id" = $1`,
      [IMAGE_ID]
    );
    await db.query(
      `INSERT INTO "Appeal" ("userId", "entityType", "entityId") VALUES (7, 'Image', $1)`,
      [IMAGE_ID]
    );

    await approve();

    expect(await imageRow()).toEqual(accepted);
  });
});

describe('approving an appeal on an image an account deletion blocked', () => {
  it.each([
    ['minor', 'minor'],
    ['poi', 'poi'],
    // The appeal is what the approval settles; a dismissed csam review is not put back.
    ['appeal', null],
    ['csam', null],
    ['not-a-review', null],
  ])('a recorded %s leaves the review flag %s, and the breadcrumbs go', async (review, flag) => {
    await db.query(
      `UPDATE "Image" SET "metadata" = jsonb_build_object(
         'accountDeletionPriorIngestion', 'Scanned',
         'accountDeletionPriorBlockedFor', NULL,
         'accountDeletionPriorNeedsReview', $2::text,
         'keep', 1)
       WHERE "id" = $1`,
      [IMAGE_ID, review]
    );

    await approve();

    const { rows } = await db.query<{
      needsReview: string | null;
      ingestion: string;
      metadata: unknown;
    }>(`SELECT "needsReview", "ingestion", "metadata" FROM "Image" WHERE "id" = $1`, [IMAGE_ID]);
    expect(rows[0]).toEqual({ needsReview: flag, ingestion: 'Scanned', metadata: { keep: 1 } });
  });
});

// Policy: LIFT_WHILE_OWNER_DELETED in @civitai/shared/account-deletion-grace: a deleted owner's image is never served.
describe('approving an appeal while the image owner is deleted', () => {
  const OWNER_ID = 7;
  const activities = async () =>
    (
      await db.query<{ activity: string }>(
        `SELECT "activity" FROM "ModActivity" WHERE "entityId" = $1 AND "activity" IN ('review', 'bulkRemove', 'reviewOwnerDeleted')`,
        [IMAGE_ID]
      )
    ).rows.map((r) => r.activity);
  beforeEach(() => vi.mocked(syncSearchIndex).mockClear());
  const seed = async (deletedAt: string | null) => {
    await db.query(`INSERT INTO "User" ("id", "deletedAt") VALUES ($1, $2)`, [OWNER_ID, deletedAt]);
    await db.query(
      `UPDATE "Image" SET "userId" = $2, "nsfwLevel" = 4, "metadata" = jsonb_build_object(
         'accountDeletionPriorIngestion', 'Blocked',
         'accountDeletionPriorBlockedFor', 'moderated',
         'accountDeletionPriorNeedsReview', 'minor',
         -- The grace block's recorded rating, a moderator's lock: it outlives the lift.
         'accountDeletionPriorNsfwLevel', 4,
         'accountDeletionPriorNsfwLevelLocked', true,
         'keep', 1)
       WHERE "id" = $1`,
      [IMAGE_ID, OWNER_ID]
    );
    await db.query(
      `INSERT INTO "JobQueue" ("type", "entityType", "entityId", "createdAt") VALUES ('BlockedImageDelete', 'Image', $1, '2026-01-01')`,
      [IMAGE_ID]
    );
  };
  const row = async () =>
    (
      await db.query<{
        ingestion: string;
        blockedFor: string | null;
        needsReview: string | null;
        metadata: unknown;
      }>(
        `SELECT "ingestion", "blockedFor", "needsReview", "metadata" FROM "Image" WHERE "id" = $1`,
        [IMAGE_ID]
      )
    ).rows[0];

  it('drops a recorded Blocked rating on the lift, so the restore re-rates the row', async () => {
    await seed('2026-11-20 00:00:00');
    await db.query(
      `UPDATE "Image" SET "metadata" = "metadata" || '{"accountDeletionPriorNsfwLevel": 32}' WHERE "id" = $1`,
      [IMAGE_ID]
    );

    await acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 });

    const { metadata } = (await row()) as { metadata: Record<string, unknown> };
    expect(metadata).not.toHaveProperty('accountDeletionPriorNsfwLevel');
    expect(metadata).not.toHaveProperty('accountDeletionPriorNsfwLevelLocked');
    // Control: the lift was recorded.
    expect(metadata).toMatchObject({ accountDeletionPriorIngestion: 'Scanned' });
  });

  it('keeps it Blocked, recorded as Scanned for an account restore, and settles the appeal', async () => {
    await seed('2026-11-20 00:00:00');

    await expect(approve()).resolves.toBeDefined();

    expect(await row()).toEqual({
      ingestion: 'Blocked',
      blockedFor: 'moderated',
      needsReview: null,
      metadata: {
        keep: 1,
        accountDeletionPriorIngestion: 'Scanned',
        accountDeletionPriorBlockedFor: null,
        accountDeletionPriorNeedsReview: 'minor',
        accountDeletionPriorNsfwLevel: 4,
        accountDeletionPriorNsfwLevelLocked: true,
      },
    });
    const { rows } = await db.query<{ status: string }>(`SELECT "status" FROM "Appeal"`);
    expect(rows).toEqual([{ status: 'Approved' }]);
    // The rating lock stays and the purge clock starts again; the pHash leaves the blocklist.
    expect(await imageRow()).toMatchObject({ nsfwLevel: 32, nsfwLevelLocked: true });
    const queued = await db.query<{ fresh: boolean }>(
      `SELECT "createdAt" > now() - interval '1 hour' AS fresh FROM "JobQueue" WHERE "entityId" = $1`,
      [IMAGE_ID]
    );
    expect(queued.rows).toEqual([{ fresh: true }]);
    expect(unblocklisted()).toEqual([{ hash: PHASH, reason: 'TOS', disabled: true }]);
    expect(vi.mocked(syncSearchIndex).mock.calls.at(-1)?.[0]).toMatchObject({ action: 'delete' });
  });

  it('an accept also keeps it Blocked, restarts its purge clock and closes the appeal', async () => {
    await seed('2026-11-20 00:00:00');

    await acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 });

    expect(await row()).toEqual({
      ingestion: 'Blocked',
      blockedFor: 'moderated',
      needsReview: null,
      metadata: {
        keep: 1,
        accountDeletionPriorIngestion: 'Scanned',
        accountDeletionPriorBlockedFor: null,
        accountDeletionPriorNeedsReview: 'minor',
        accountDeletionPriorNsfwLevel: 4,
        accountDeletionPriorNsfwLevelLocked: true,
      },
    });
    expect(await imageRow()).toMatchObject({ nsfwLevel: 32, nsfwLevelLocked: true });
    const queued = await db.query<{ fresh: boolean }>(
      `SELECT "createdAt" > now() - interval '1 hour' AS fresh FROM "JobQueue" WHERE "entityId" = $1`,
      [IMAGE_ID]
    );
    expect(queued.rows).toEqual([{ fresh: true }]);
    const { rows } = await db.query<{ status: string }>(`SELECT "status" FROM "Appeal"`);
    expect(rows).toEqual([{ status: 'Approved' }]);
    expect(vi.mocked(syncSearchIndex).mock.calls.at(-1)?.[0]).toMatchObject({ action: 'delete' });
    // No takedown activity ('review'), which the CDN sync and the purge read as a moderator removal.
    expect(await activities()).toEqual(['reviewOwnerDeleted']);
  });

  it('an accept restores it when the owner is not deleted', async () => {
    await seed(null);

    await acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 });

    expect(await row()).toMatchObject({ ingestion: 'Scanned', blockedFor: null });
    expect(await activities()).toEqual(['review']);
  });

  it('restores it when the owner is not deleted', async () => {
    await seed(null);

    await approve();

    expect(await row()).toEqual({
      ingestion: 'Scanned',
      blockedFor: null,
      needsReview: 'minor',
      metadata: { keep: 1 },
    });
  });

  it.each([
    ['an array', '[1]'],
    ['a scalar', '"x"'],
  ])(
    'with %s for metadata, records the lift and approves rather than reopens',
    async (_shape, value) => {
      await seed('2026-11-20 00:00:00');
      await db.query(`UPDATE "Image" SET "metadata" = $2::jsonb WHERE "id" = $1`, [
        IMAGE_ID,
        value,
      ]);

      await expect(approve()).resolves.toBeDefined();

      expect(await row()).toMatchObject({
        ingestion: 'Blocked',
        metadata: {
          accountDeletionPriorIngestion: 'Scanned',
          accountDeletionPriorBlockedFor: null,
        },
      });
      const { rows } = await db.query<{ status: string }>(`SELECT "status" FROM "Appeal"`);
      expect(rows).toEqual([{ status: 'Approved' }]);
    }
  );
});

describe('approving an appeal on an image whose metadata is not an object', () => {
  it('approves it and leaves the metadata as it was', async () => {
    await db.query(`UPDATE "Image" SET "metadata" = 'null'::jsonb WHERE "id" = $1`, [IMAGE_ID]);

    await approve();

    const { rows } = await db.query<{
      needsReview: string | null;
      ingestion: string;
      metadata: unknown;
    }>(`SELECT "needsReview", "ingestion", "metadata" FROM "Image" WHERE "id" = $1`, [IMAGE_ID]);
    expect(rows[0]).toEqual({ needsReview: null, ingestion: 'Scanned', metadata: null });
  });
});

describe('approving an appeal on an image a rule held', () => {
  it('drops the rule keys and keeps the rest of the metadata', async () => {
    await db.query(
      `UPDATE "Image" SET "metadata" = '{"keep": 1, "ruleId": "rule-csam-1", "ruleReason": "csam hold"}'::jsonb WHERE "id" = $1`,
      [IMAGE_ID]
    );

    await approve();

    const { rows } = await db.query<{ metadata: unknown }>(
      `SELECT "metadata" FROM "Image" WHERE "id" = $1`,
      [IMAGE_ID]
    );
    expect(rows[0]).toEqual({ metadata: { keep: 1 } });
  });
});

// Deliberate (civitai/civitai#11540): a lift keeps a rule's Hold unless the review being cleared is
// the Hold's own. Twin of the main app's cases in
// src/server/services/__tests__/image-block-appeal-flag.behavior.test.ts.
describe('a lift keeps the review of a rule that still holds the image', () => {
  const HOLD = 1;
  const BLOCK = 2;
  const DELETED = 99;
  const KEPT = { keep: 1, ruleId: HOLD, ruleReason: 'held' };

  beforeEach(async () => {
    await db.exec(
      `ALTER TABLE "Image" ADD COLUMN "minor" BOOLEAN NOT NULL DEFAULT FALSE,
         ADD COLUMN "poi" BOOLEAN NOT NULL DEFAULT FALSE;
       INSERT INTO "ModerationRule" (id, action) VALUES (${HOLD}, 'Hold'), (${BLOCK}, 'Block');`
    );
  });

  const withRule = (ruleId: number | null, needsReview: string | null) =>
    db.query(
      `UPDATE "Image" SET "needsReview" = $3,
         metadata = CASE WHEN $2::int IS NULL THEN '{"keep": 1}'::jsonb
           ELSE jsonb_build_object('ruleId', $2::int, 'ruleReason', 'held', 'keep', 1) END
       WHERE id = $1`,
      [IMAGE_ID, ruleId, needsReview]
    );
  const row = async () =>
    (
      await db.query<{ needsReview: string | null; ingestion: string; metadata: unknown }>(
        `SELECT "needsReview", "ingestion", "metadata" FROM "Image" WHERE "id" = $1`,
        [IMAGE_ID]
      )
    ).rows[0];
  const accept = () => acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 });

  it.each(['minor', 'poi', 'appeal'])(
    'accepting out of the %s review puts a Hold back under review',
    async (review) => {
      await withRule(HOLD, review);
      await accept();
      expect(await row()).toEqual({ needsReview: 'modRule', ingestion: 'Scanned', metadata: KEPT });
    }
  );

  it.each([
    ['a Block rule', BLOCK, 'minor'],
    ['a deleted rule', DELETED, 'minor'],
    ['no rule', null, 'minor'],
    ["the Hold's own review", HOLD, 'modRule'],
  ])('accepting lifts as before under %s', async (_, ruleId, review) => {
    await withRule(ruleId, review);
    await accept();
    expect(await row()).toEqual({ needsReview: null, ingestion: 'Scanned', metadata: { keep: 1 } });
  });

  // A decision lifts only what it reviewed: the CSAM accept is no exception to the Hold.
  it.each([
    ['puts a Hold back under review', HOLD, { needsReview: 'modRule', metadata: KEPT }],
    ['lifts as before with no rule', DELETED, { needsReview: null, metadata: { keep: 1 } }],
  ])('the CSAM review accept %s', async (_, ruleId, expected) => {
    await withRule(ruleId, 'csam');
    // Live under the flag: the CSAM accept never restores a removed image.
    await db.query(
      `UPDATE "Image" SET ingestion = 'Scanned', "blockedFor" = NULL, "nsfwLevel" = 1 WHERE id = $1`,
      [IMAGE_ID]
    );
    await acceptCsamReviewedImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 });
    expect(await row()).toEqual({ ...expected, ingestion: 'Scanned' });
  });

  it('an approved appeal puts a Hold back under review', async () => {
    await withRule(HOLD, 'appeal');
    await approve();
    expect(await row()).toEqual({ needsReview: 'modRule', ingestion: 'Scanned', metadata: KEPT });
  });

  // The edit records the Hold it replaced, so the block cannot be told to be the rule's own.
  it('an approved appeal puts a row under a rule tightened from Hold to Block back under review', async () => {
    await withRule(HOLD, 'appeal');
    await db.query(`UPDATE "ModerationRule" SET action = 'Block' WHERE id = $1`, [HOLD]);
    await db.query(`INSERT INTO "ModerationRuleVersion" ("ruleId", action) VALUES ($1, 'Hold')`, [
      HOLD,
    ]);
    await approve();
    expect(await row()).toEqual({ needsReview: 'modRule', ingestion: 'Scanned', metadata: KEPT });
  });

  describe('under a rule whose current action is Block', () => {
    const BLOCKED_BY_RULE = { keep: 1, ruleId: BLOCK, ruleReason: 'held' };
    const live = () =>
      db.query(
        `UPDATE "Image" SET ingestion = 'Scanned', "blockedFor" = NULL, "nsfwLevel" = 4,
           "nsfwLevelLocked" = FALSE WHERE id = $1`,
        [IMAGE_ID]
      );
    const blockState = async () =>
      (
        await db.query(
          `SELECT "ingestion", "blockedFor", "nsfwLevel", "needsReview", "metadata" FROM "Image" WHERE "id" = $1`,
          [IMAGE_ID]
        )
      ).rows[0];
    const appealState = async () =>
      (
        await db.query<{ status: string; resolvedAt: Date | null }>(
          `SELECT status, "resolvedAt" FROM "Appeal" WHERE "entityId" = $1`,
          [IMAGE_ID]
        )
      ).rows;
    const ruleNotices = () =>
      vi.mocked(notifyImageRuleBlocked).mock.calls.map(([notice]) => notice.imageId);
    beforeEach(() => vi.mocked(notifyImageRuleBlocked).mockClear());

    it('accepting a live row out of another review applies the Block and tells the owner', async () => {
      await withRule(BLOCK, 'minor');
      await db.query(`DELETE FROM "Appeal"`);
      await live();
      await accept();
      expect(await blockState()).toEqual({
        ingestion: 'Blocked',
        blockedFor: 'moderated',
        nsfwLevel: 32,
        needsReview: null,
        metadata: BLOCKED_BY_RULE,
      });
      expect(ruleNotices()).toEqual([IMAGE_ID]);
      // Its own activity: not the deleted-owner keep, and not a takedown.
      const logged = await db.query<{ activity: string }>(
        `SELECT "activity" FROM "ModActivity" WHERE "entityId" = $1 AND "activity" IN ('review', 'reviewOwnerDeleted', 'liftRuleBlocked')`,
        [IMAGE_ID]
      );
      expect(logged.rows.map((r) => r.activity)).toEqual(['liftRuleBlocked']);
    });

    // The scan runs enabled rules only, so a lift must not apply the Block of a disabled one.
    it('accepting a live row under a disabled Block rule lifts it and strips the rule keys', async () => {
      await db.query(`UPDATE "ModerationRule" SET enabled = false WHERE id = $1`, [BLOCK]);
      await withRule(BLOCK, 'minor');
      await db.query(`DELETE FROM "Appeal"`);
      await live();
      await accept();
      expect(await blockState()).toEqual({
        ingestion: 'Scanned',
        blockedFor: null,
        // Re-rated by the update_nsfw_levels_new stand-in, as any restored row is.
        nsfwLevel: 1,
        needsReview: null,
        metadata: { keep: 1 },
      });
      expect(ruleNotices()).toEqual([]);
    });

    it('an accept that applies the Block keeps the pHash on the blocklist', async () => {
      await withRule(BLOCK, 'minor');
      await db.query(`DELETE FROM "Appeal"`);
      await live();
      await accept();
      expect(await blockState()).toMatchObject({ ingestion: 'Blocked' });
      expect(unblocklisted()).toEqual([]);
    });

    it("an accept of the rule's own review takes the pHash off the blocklist", async () => {
      await withRule(BLOCK, 'modRule');
      await live();
      await accept();
      expect(unblocklisted()).toEqual([{ hash: PHASH, reason: 'TOS', disabled: true }]);
    });

    it('accepting a live row under appeal applies the Block and leaves the appeal pending', async () => {
      await withRule(BLOCK, 'appeal');
      await live();
      await accept();
      expect(await blockState()).toMatchObject({ ingestion: 'Blocked', needsReview: 'appeal' });
      const appeal = await db.query(`SELECT status FROM "Appeal" WHERE "entityId" = $1`, [
        IMAGE_ID,
      ]);
      expect(appeal.rows).toEqual([{ status: 'Pending' }]);
    });

    it('the CSAM review accept of a live row applies the Block, clearing the CSAM review', async () => {
      await withRule(BLOCK, 'csam');
      await db.query(`DELETE FROM "Appeal"`);
      await live();
      await acceptCsamReviewedImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 });
      expect(await blockState()).toEqual({
        ingestion: 'Blocked',
        blockedFor: 'moderated',
        nsfwLevel: 32,
        needsReview: null,
        metadata: BLOCKED_BY_RULE,
      });
    });

    // The approval restored nothing, so the appeal is reopened as a failed one is: no refund, no notice.
    it('an approved appeal on a live row applies the Block and reopens the appeal unrefunded', async () => {
      await withRule(BLOCK, 'appeal');
      await live();
      vi.mocked(refundAppealFee).mockClear();
      vi.mocked(notifyAppealResolved).mockClear();
      const refusal = await approve().catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(AppealRuleBlockedError);
      expect((refusal as InstanceType<typeof AppealRuleBlockedError>).refusal).toBe(
        APPEAL_RULE_BLOCKED
      );
      expect(await blockState()).toEqual({
        ingestion: 'Blocked',
        blockedFor: 'moderated',
        nsfwLevel: 32,
        needsReview: 'appeal',
        metadata: BLOCKED_BY_RULE,
      });
      expect(await appealState()).toEqual([{ status: 'Pending', resolvedAt: null }]);
      expect(refundAppealFee).not.toHaveBeenCalled();
      expect(notifyAppealResolved).not.toHaveBeenCalled();
      // Nothing was approved, so the hash stays on the blocklist.
      expect(unblocklisted()).toEqual([]);
      expect(ruleNotices()).toEqual([IMAGE_ID]);
      expect(
        (await db.query(`SELECT "entityType", "entityId", activity FROM "ModActivity"`)).rows
      ).toEqual([
        {
          entityType: 'image',
          entityId: IMAGE_ID,
          activity: APPEAL_REOPENED_RULE_BLOCKED_ACTIVITY,
        },
      ]);
    });

    // The moderator decides a second approval knowingly: the copy says it lifts the Block, and it does.
    it('a second approval of an appeal the Block reopened lifts the Block, as its copy says', async () => {
      await withRule(BLOCK, 'appeal');
      await live();
      const refusal = await approve().catch((e: unknown) => e);
      expect((refusal as InstanceType<typeof AppealRuleBlockedError>).refusal).toContain(
        'Approving it again lifts that block'
      );
      await approve();
      expect(await blockState()).toMatchObject({ ingestion: 'Scanned', blockedFor: null });
      expect(await appealState()).toEqual([{ status: 'Approved', resolvedAt: expect.any(Date) }]);
    });

    it('an approval that applies the Block leaves the appeal Pending when a later step fails', async () => {
      await withRule(BLOCK, 'appeal');
      await live();
      vi.mocked(notifyImageRuleBlocked).mockRejectedValueOnce(new Error('notify down'));
      await expect(approve()).rejects.toThrow('notify down');
      expect(await appealState()).toEqual([{ status: 'Pending', resolvedAt: null }]);
    });

    it("accepting the rule's own review on a live row lifts it", async () => {
      await withRule(BLOCK, 'modRule');
      await live();
      await accept();
      // The level is the recompute's after a lift.
      expect(await blockState()).toMatchObject({
        ingestion: 'Scanned',
        blockedFor: null,
        needsReview: null,
        metadata: { keep: 1 },
      });
      expect(ruleNotices()).toEqual([]);
    });

    it('an approved appeal on a row the rule itself blocked lifts it', async () => {
      await withRule(BLOCK, 'appeal');
      await approve();
      expect(await row()).toEqual({
        needsReview: null,
        ingestion: 'Scanned',
        metadata: { keep: 1 },
      });
      expect(ruleNotices()).toEqual([]);
    });

    it('an approved appeal on a row blocked while the rule was a Hold puts it back under review', async () => {
      await withRule(BLOCK, 'appeal');
      await db.query(`INSERT INTO "ModerationRuleVersion" ("ruleId", action) VALUES ($1, 'Hold')`, [
        BLOCK,
      ]);
      await approve();
      expect(await row()).toEqual({
        needsReview: 'modRule',
        ingestion: 'Scanned',
        metadata: BLOCKED_BY_RULE,
      });
    });

    it('an approved appeal on a row blocked by something other than the rule puts it back under review', async () => {
      await withRule(BLOCK, 'appeal');
      await db.query(`UPDATE "Image" SET "blockedFor" = 'tos' WHERE id = $1`, [IMAGE_ID]);
      await approve();
      expect(await row()).toEqual({
        needsReview: 'modRule',
        ingestion: 'Scanned',
        metadata: BLOCKED_BY_RULE,
      });
    });
  });

  // A scanner block clears the review but leaves the rule's keys: the Hold was never reviewed.
  it('an unblock of a scanner block puts a Hold back under review', async () => {
    await withRule(HOLD, null);
    await acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2, restoreRemoved: true });
    expect(await row()).toEqual({ needsReview: 'modRule', ingestion: 'Scanned', metadata: KEPT });
  });

  // An account-deletion grace block clears the review and records it; the lift keeps the rule's keys.
  const graceBlocked = (prior: string, needsReview: string | null = null) =>
    db.query(
      `UPDATE "Image" SET "needsReview" = $3, "userId" = 7, metadata = jsonb_build_object(
         'accountDeletionPriorIngestion', 'Scanned', 'accountDeletionPriorBlockedFor', NULL,
         'accountDeletionPriorNeedsReview', $2::text, 'ruleId', ${HOLD}, 'ruleReason', 'held', 'keep', 1)
       WHERE id = $1`,
      [IMAGE_ID, prior, needsReview]
    );

  it.each([
    ['minor', 'minor'],
    ['newUser', 'modRule'],
  ])('an approved appeal on a grace block that recorded %s leaves %s', async (prior, review) => {
    await graceBlocked(prior, 'appeal');
    await approve();
    expect(await row()).toEqual({ needsReview: review, ingestion: 'Scanned', metadata: KEPT });
  });

  // The approval must not re-block what the moderator's restore just put back: under a Block rule it
  // keeps the row as the restore left it (live, rule keys and the recorded minor review kept). A
  // restore out of the appeal queue settles the appeal itself, so this one is out of another review.
  it('an approval after a restore under a Block rule leaves the row live', async () => {
    await graceBlocked('minor');
    await db.query(
      `UPDATE "Image" SET metadata = jsonb_set(metadata, '{ruleId}', to_jsonb($2::int)) WHERE id = $1`,
      [IMAGE_ID, BLOCK]
    );
    vi.mocked(notifyImageRuleBlocked).mockClear();
    await acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2, restoreRemoved: true });
    const unblocked = {
      needsReview: 'minor',
      ingestion: 'Scanned',
      metadata: { ...KEPT, ruleId: BLOCK },
    };
    expect(await row()).toEqual(unblocked);
    await approve();
    expect(await row()).toEqual(unblocked);
    const appeal = await db.query<{ status: string }>(
      `SELECT status FROM "Appeal" WHERE "entityId" = $1`,
      [IMAGE_ID]
    );
    expect(appeal.rows).toEqual([{ status: 'Approved' }]);
    expect(vi.mocked(notifyImageRuleBlocked)).not.toHaveBeenCalled();
  });

  // The appellant is told the image gets one more review before it shows, and the log says so beside
  // the approval. Delete these and an appellant whose image stays hidden reads "restored".
  describe('the appellant of an approval the Hold keeps is told it gets one more review', () => {
    const activities = async () =>
      (
        await db.query<{ activity: string }>(
          `SELECT activity FROM "ModActivity" WHERE "entityId" = $1 ORDER BY activity`,
          [IMAGE_ID]
        )
      ).rows.map((r) => r.activity);
    const noticeDetails = () => vi.mocked(notifyAppealResolved).mock.calls.at(-1)?.[0].details;
    beforeEach(async () => {
      vi.mocked(notifyAppealResolved).mockClear();
      await db.query(`INSERT INTO "User" (id, email, username) VALUES (7, 'a@b.test', 'a')`);
    });
    const emailed = async () => {
      const { emailAppealResolution } = await import('../image-moderation-effects');
      return vi.mocked(emailAppealResolution).mock.calls.at(-1)?.[0].keptForReviewIds;
    };

    it('an approved appeal kept under the Hold sends the variant and logs both', async () => {
      await withRule(HOLD, 'appeal');
      expect(await approve()).toMatchObject({ keptForReview: true });
      expect(noticeDetails()).toEqual({ keptForReview: true });
      expect(await emailed()).toEqual([IMAGE_ID]);
      expect(await activities()).toEqual(['appealKeptForReview', 'resolveAppeal']);
    });

    it('an approved appeal with no Hold sends the normal notice and email', async () => {
      await withRule(BLOCK, 'appeal');
      expect(await approve()).toMatchObject({ keptForReview: false });
      expect(noticeDetails()).toBeUndefined();
      expect(await emailed()).toEqual([]);
      expect(await activities()).toEqual(['resolveAppeal']);
    });

    it('an accept out of the appeal review kept under the Hold sends the variant and logs both', async () => {
      await withRule(HOLD, 'appeal');
      expect(await accept()).toMatchObject({ appeal: { keptForReview: true } });
      expect(noticeDetails()).toEqual({ keptForReview: true });
      expect(await emailed()).toEqual([IMAGE_ID]);
      expect(await activities()).toEqual(['appealKeptForReview', 'review']);
    });

    it('an accept out of the appeal review with no Hold sends the normal notice', async () => {
      await withRule(null, 'appeal');
      expect(await accept()).toMatchObject({ appeal: { keptForReview: false } });
      expect(noticeDetails()).toBeUndefined();
      expect(await activities()).toEqual(['review']);
    });

    // Its own review already under the Hold: the approval settles the appeal, never the Hold.
    it('an approved appeal on a row already under the Hold keeps it', async () => {
      await withRule(HOLD, 'modRule');
      expect(await approve()).toMatchObject({ keptForReview: true });
      expect(await row()).toEqual({ needsReview: 'modRule', ingestion: 'Scanned', metadata: KEPT });
    });
  });

  it('a lift while the owner is deleted records the Hold for the restore, keeping the rule keys', async () => {
    await graceBlocked('newUser', 'appeal');
    await db.query(`INSERT INTO "User" (id, "deletedAt") VALUES (7, now())`);
    await approve();
    const { metadata, needsReview } = await row();
    expect({ needsReview, metadata }).toMatchObject({
      needsReview: null,
      metadata: { ...KEPT, accountDeletionPriorNeedsReview: 'modRule' },
    });
  });
});

describe('rejecting an appeal on a rating-locked Blocked image', () => {
  it('leaves the level, the lock and the blocklist alone', async () => {
    await resolveImageAppeal({
      csamReview: true,
      imageId: IMAGE_ID,
      status: 'Rejected',
      resolvedReason: 'violation-confirmed',
      userId: 2,
    });

    expect(await imageRow()).toEqual({
      ingestion: 'Blocked',
      nsfwLevel: 32,
      nsfwLevelLocked: true,
    });
    expect(chInsert).not.toHaveBeenCalled();
  });
});

describe('approving when the moderator-only review flag holds the image', () => {
  it('is refused, and leaves it Blocked and locked', async () => {
    const { FLAG_KEPT_THROUGH_BLOCK } = await import('$lib/image-review');
    await db.query(`UPDATE "Image" SET "needsReview" = $2 WHERE "id" = $1`, [
      IMAGE_ID,
      FLAG_KEPT_THROUGH_BLOCK,
    ]);

    await expect(approve()).rejects.toThrow(/cannot put it back/);

    expect(await imageRow()).toEqual({
      ingestion: 'Blocked',
      nsfwLevel: 32,
      nsfwLevelLocked: true,
    });
    expect(chInsert).not.toHaveBeenCalled();
  });
});

describe('a restore that recomputes the level: models index', () => {
  it.each([
    ['an approved appeal', approve],
    ['an accept', () => acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 })],
  ])('%s hands the re-rated image over', async (_, restore) => {
    vi.mocked(queueDocumentsForImageMinorChanges).mockClear();

    await restore();

    expect(queueDocumentsForImageMinorChanges).toHaveBeenCalledWith({ levelImageIds: [IMAGE_ID] });
  });
});

describe('a restore that leaves the image with no rating', () => {
  // As the real recompute does for an image with no live tags: it leaves the row as it is.
  beforeEach(async () => {
    await db.exec(`CREATE OR REPLACE FUNCTION update_nsfw_levels_new(ids INTEGER[]) RETURNS VOID
      LANGUAGE SQL AS $$ SELECT $$;`);
  });

  const queued = async () =>
    (
      await db.query(
        `SELECT 1 FROM "JobQueue" WHERE "type" = 'ImageScan' AND "entityType" = 'Image' AND "entityId" = $1`,
        [IMAGE_ID]
      )
    ).rows.length;

  it.each([
    ['an approved appeal', approve],
    ['an accept', () => acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 })],
  ])('%s sends it back to the scanner instead of leaving it Scanned', async (_, restore) => {
    await restore();

    expect(await imageRow()).toEqual({ ingestion: 'Rescan', nsfwLevel: 0, nsfwLevelLocked: false });
    expect(await queued()).toBe(1);
  });

  const reviews = async () =>
    (
      await db.query(
        `SELECT 1 FROM "ModActivity" WHERE "entityType" = 'image' AND "entityId" = $1 AND "activity" = 'review'`,
        [IMAGE_ID]
      )
    ).rows.length;

  it('an accept still rescans: its own review row is written after the rescan', async () => {
    await acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 });

    expect(await reviews()).toBe(1);
    expect(await imageRow()).toMatchObject({ ingestion: 'Rescan', nsfwLevel: 0 });
    expect(await queued()).toBe(1);
  });

  it.each([
    ['an approved appeal', approve],
    ['an accept', () => acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 })],
  ])('%s does not re-audit an image a moderator reviewed before', async (_, restore) => {
    await db.query(
      `INSERT INTO "ModActivity" ("entityType", "entityId", "activity") VALUES ('image', $1, 'review')`,
      [IMAGE_ID]
    );

    await restore();

    expect(await imageRow()).toMatchObject({ ingestion: 'Scanned', nsfwLevel: 0 });
    expect(await queued()).toBe(0);
  });

  it('keeps the ruling on an accept from the review queue: no rescan, nothing queued', async () => {
    // The accept disables the review tags; the row stays, so the scanner has tagged this image.
    await db.query(`INSERT INTO "ImageTagForReview" ("imageId", "tagId") VALUES ($1, 5)`, [
      IMAGE_ID,
    ]);
    await db.query(`INSERT INTO "TagsOnImageDetails" VALUES ($1, 5, TRUE)`, [IMAGE_ID]);

    await acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 });

    expect(await imageRow()).toMatchObject({ ingestion: 'Scanned', nsfwLevel: 0 });
    expect(await queued()).toBe(0);
  });

  it('marks an image out of scan retries Error, with nothing queued', async () => {
    await db.query(`UPDATE "Image" SET "scanJobs" = '{"retryCount": 9}' WHERE id = $1`, [IMAGE_ID]);

    await approve();

    expect(await imageRow()).toEqual({ ingestion: 'Error', nsfwLevel: 0, nsfwLevelLocked: false });
    expect(await queued()).toBe(0);
  });

  it('leaves an image already queued for a scan queued once', async () => {
    await db.query(
      `INSERT INTO "JobQueue" ("type", "entityType", "entityId") VALUES ('ImageScan', 'Image', $1)`,
      [IMAGE_ID]
    );

    await approve();

    expect(await queued()).toBe(1);
  });

  it('keeps an image the recompute rates Scanned, with nothing queued (control)', async () => {
    await db.exec(`CREATE OR REPLACE FUNCTION update_nsfw_levels_new(ids INTEGER[]) RETURNS VOID
      LANGUAGE SQL AS $$ UPDATE "Image" SET "nsfwLevel" = 1 WHERE id = ANY(ids)
        AND NOT "nsfwLevelLocked" AND "ingestion" = 'Scanned' AND "blockedFor" IS NULL; $$;`);

    await approve();

    expect(await imageRow()).toMatchObject({ ingestion: 'Scanned', nsfwLevel: 1 });
    expect(await queued()).toBe(0);
  });
});

// The action checks the withheld rule before it writes; each write checks it again itself. Here the
// image becomes withheld between the two: a CSAM-blocked copy lands on its url just before the
// `nth` UPDATE of "Image" runs.
describe('a write that races the image becoming withheld', () => {
  const race = { nth: 0, seen: 0 };
  const WITHHOLD = `INSERT INTO "Image" ("id", "url", "blockedFor", "ingestion") VALUES (999, 'shared', 'CSAM', 'Blocked')`;
  // At the driver: every statement the services build reaches PGlite through `db.query`.
  const racing = () => {
    const query = db.query.bind(db);
    db.query = (async (text: string, ...rest: unknown[]) => {
      if (/^update "Image"/i.test(text) && ++race.seen === race.nth) await db.exec(WITHHOLD);
      return query(text, ...(rest as []));
    }) as typeof db.query;
  };

  beforeEach(async () => {
    race.nth = 0;
    race.seen = 0;
    // The withheld fixture brings its own, wider "TextScanHold" than the base schema's.
    await db.exec(
      `DROP TABLE "TextScanHold";
       ${CSAM_LINK_TABLES_SQL}
       ${WITHHELD_TABLES_SQL.replace(/^CREATE TABLE "(User|TagsOnImageDetails)".*$/gm, '')}
       ALTER TABLE "User" ADD COLUMN "meta" JSONB, ADD COLUMN "bannedAt" TIMESTAMP(3);
       ALTER TABLE "Image" ADD COLUMN "url" TEXT, ADD COLUMN "createdAt" TIMESTAMP(3) DEFAULT now(),
         ADD COLUMN "minor" BOOLEAN NOT NULL DEFAULT FALSE, ADD COLUMN "poi" BOOLEAN NOT NULL DEFAULT FALSE,
         ADD COLUMN "scannedAt" TIMESTAMP(3);
       UPDATE "Image" SET "url" = 'shared', "userId" = 7;
       INSERT INTO "User" ("id") VALUES (7);`
    );
    racing();
  });

  const withheldNow = () =>
    db.query(`SELECT 1 FROM "Image" WHERE id = 999`).then((r) => r.rows.length === 1);

  it('an approval leaves it removed and the appeal Pending', async () => {
    race.nth = 1;
    await expect(
      resolveImageAppeal({
        csamReview: false,
        imageId: IMAGE_ID,
        status: 'Approved',
        resolvedReason: 'misclassified',
        userId: 2,
      })
    ).rejects.toBeInstanceOf(AppealRestoreRefusedError);

    expect(await withheldNow()).toBe(true);
    expect(await imageRow()).toMatchObject({ ingestion: 'Blocked', nsfwLevel: 32 });
    const appeal = await db.query<{ status: string }>(`SELECT status FROM "Appeal"`);
    expect(appeal.rows).toEqual([{ status: 'Pending' }]);
  });

  it('an accept leaves it removed', async () => {
    race.nth = 1;
    await expect(
      acceptImage({ csamReview: false, imageId: IMAGE_ID, userId: 2, restoreRemoved: true })
    ).rejects.toBeInstanceOf(WithheldImageError);

    expect(await imageRow()).toMatchObject({ ingestion: 'Blocked', nsfwLevel: 32 });
  });

  it("an accept's rescan of an unrated image, after the lift, sends nothing to the scanner", async () => {
    await db.exec(`CREATE OR REPLACE FUNCTION update_nsfw_levels_new(ids INTEGER[]) RETURNS VOID
      LANGUAGE SQL AS $$ SELECT $$;`);
    race.nth = 2;
    await acceptImage({ csamReview: false, imageId: IMAGE_ID, userId: 2, restoreRemoved: true });

    expect(await imageRow()).toMatchObject({ ingestion: 'Scanned', nsfwLevel: 0 });
    const queued = await db.query(`SELECT 1 FROM "JobQueue" WHERE "type" = 'ImageScan'`);
    expect(queued.rows).toEqual([]);
  });

  it('a rating leaves its level', async () => {
    race.nth = 1;
    await expect(
      updateImageNsfwLevel({ csamReview: false, id: IMAGE_ID, nsfwLevel: 1, userId: 2 })
    ).rejects.toBeInstanceOf(WithheldImageError);

    expect(await imageRow()).toMatchObject({ nsfwLevel: 32 });
  });

  it('an ingestion-error resolve leaves it in Error', async () => {
    await db.exec(
      `UPDATE "Image" SET ingestion = 'Error', "blockedFor" = NULL, "needsReview" = NULL WHERE id = ${IMAGE_ID}`
    );
    race.nth = 1;
    await expect(
      resolveIngestionError({ csamReview: false, id: IMAGE_ID, nsfwLevel: 1, userId: 2 })
    ).rejects.toBeInstanceOf(WithheldImageError);

    expect(await imageRow()).toMatchObject({ ingestion: 'Error' });
  });

  it('a stuck-image rescan leaves it Pending', async () => {
    await db.exec(
      `UPDATE "Image" SET ingestion = 'Pending', "blockedFor" = NULL, "nsfwLevelLocked" = FALSE,
         "createdAt" = now() - interval '1 day' WHERE id = ${IMAGE_ID}`
    );
    race.nth = 1;
    expect(await rescanStuckImages({ imageIds: [IMAGE_ID], userId: 2, viewer: undefined })).toEqual(
      { ok: true, count: 0, skipped: 1 }
    );

    expect(await imageRow()).toMatchObject({ ingestion: 'Pending' });
  });
});

describe('the lift resets the Blocked level in its own statement', () => {
  const lockedRow = async () =>
    (
      await db.query<{
        ingestion: string;
        blockedFor: string | null;
        nsfwLevel: number;
        nsfwLevelLocked: boolean;
      }>(
        `SELECT "ingestion", "blockedFor", "nsfwLevel", "nsfwLevelLocked" FROM "Image" WHERE "id" = $1`,
        [IMAGE_ID]
      )
    ).rows[0];

  it.each([
    ['an approved appeal', approve],
    ['an accept', () => acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 })],
  ])(
    '%s whose next step throws still leaves the row fully lifted: 0 and unlocked',
    async (_, lift) => {
      // The delete-queue cleanup runs right after the lift statement; without its table it throws.
      await db.exec(`DROP TABLE "JobQueue"`);

      await expect(lift()).rejects.toThrow();

      expect(await lockedRow()).toEqual({
        ingestion: 'Scanned',
        blockedFor: null,
        nsfwLevel: 0,
        nsfwLevelLocked: false,
      });
    }
  );

  it.each([
    ['an approved appeal', approve],
    ['an accept', () => acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 })],
  ])('%s keeps any other level and its lock', async (_, lift) => {
    await db.query(`UPDATE "Image" SET "nsfwLevel" = 4 WHERE "id" = $1`, [IMAGE_ID]);

    await lift();

    expect(await lockedRow()).toEqual({
      ingestion: 'Scanned',
      blockedFor: null,
      nsfwLevel: 4,
      nsfwLevelLocked: true,
    });
  });

  it.each([
    ['an approved appeal', approve],
    ['an accept', () => acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 })],
  ])(
    '%s while the owner is deleted keeps the Blocked level, its lock and the block',
    async (_, lift) => {
      await db.query(`INSERT INTO "User" ("id", "deletedAt") VALUES (7, '2026-11-20 00:00:00')`);
      await db.query(`UPDATE "Image" SET "userId" = 7 WHERE "id" = $1`, [IMAGE_ID]);

      await lift();

      expect(await lockedRow()).toEqual({
        ingestion: 'Blocked',
        blockedFor: 'moderated',
        nsfwLevel: 32,
        nsfwLevelLocked: true,
      });
    }
  );

  // A row an earlier lift left Scanned with no block reason, still at the Blocked level and locked.
  it('an accept takes a half-lifted row off the Blocked level', async () => {
    await db.query(
      `UPDATE "Image" SET "ingestion" = 'Scanned', "blockedFor" = NULL, "needsReview" = NULL WHERE "id" = $1`,
      [IMAGE_ID]
    );

    await acceptImage({ csamReview: true, imageId: IMAGE_ID, userId: 2 });

    expect(await lockedRow()).toEqual({
      ingestion: 'Scanned',
      blockedFor: null,
      nsfwLevel: 1,
      nsfwLevelLocked: false,
    });
  });
});
