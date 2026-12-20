import type { PGlite } from '@electric-sql/pglite';
import { Kysely, sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ThumbnailCache from '../thumbnail-cache';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import { moderatorWithheldSql } from '../../../../../../packages/civitai-shared/src/retracted-media-tier';

/**
 * An image withheld from moderators can reach the minor queue (an owner's flag or review request
 * queues it like any other). Resolving it there must never lift the withholding: it comes from rows
 * and urls the accept does not write.
 */

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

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
vi.mock('../tags-on-image.service', () => ({
  upsertTagsOnImageNew: vi.fn(),
  disableMinorTagsAfterRuling: vi.fn(async () => undefined),
}));
vi.mock('../mod-activity', () => ({
  recordModActivity: vi.fn(async () => undefined),
  insertModActivityBatch: vi.fn(async () => undefined),
}));
vi.mock('../search-index', () => ({ syncSearchIndex: vi.fn() }));
// The models-index requeue is covered in image-models-reindex.pglite.test.ts; this schema has no Post table.
vi.mock('../image-models-reindex', () => ({
  queueDocumentsForImageMinorChanges: vi.fn(async () => undefined),
}));

// The article lookup is covered in article-cover-reindex.pglite.test.ts; this schema has no Article table.
vi.mock('../article-cover-reindex', () => ({
  queueArticlesForCoverImages: vi.fn(async () => undefined),
}));

const { acceptImage } = await import('../image-moderation.service');

const SCHEMA = `
${CSAM_LINK_TABLES_SQL}
${WITHHELD_TABLES_SQL}
CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Model');
CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
CREATE DOMAIN "ImageIngestionStatus" AS TEXT;
ALTER TABLE "User" ADD "deletedAt" TIMESTAMP(3), ADD "bannedAt" TIMESTAMP(3), ADD email TEXT, ADD username TEXT;
CREATE TABLE "ModerationRule" ("id" INTEGER PRIMARY KEY, "action" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
CREATE TABLE "ModerationRuleVersion" ("ruleId" INTEGER, "action" TEXT);
CREATE TABLE "Image" (
  "id" INTEGER PRIMARY KEY, url TEXT NOT NULL, "type" TEXT, "needsReview" TEXT, "blockedFor" TEXT,
  "ingestion" TEXT, "metadata" JSONB, "pHash" BIGINT, "postId" INTEGER, "userId" INTEGER,
  "updatedAt" TIMESTAMP(3), "nsfwLevel" INTEGER NOT NULL DEFAULT 0,
  "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT FALSE, "minor" BOOLEAN NOT NULL DEFAULT FALSE,
  "scannedAt" TIMESTAMP(3), "scanJobs" JSONB
);
CREATE TABLE "ImageTagForReview" ("imageId" INTEGER, "tagId" INTEGER);
CREATE TABLE "JobQueue" ("type" TEXT, "entityType" TEXT, "entityId" INTEGER, "data" JSONB,
  PRIMARY KEY ("entityType", "entityId", "type"));
CREATE TABLE "Appeal" (
  "id" SERIAL PRIMARY KEY, "userId" INTEGER NOT NULL, "entityType" "EntityType" NOT NULL,
  "entityId" INTEGER NOT NULL, "status" "AppealStatus" NOT NULL DEFAULT 'Pending', "resolvedBy" INTEGER,
  "resolvedAt" TIMESTAMP(3), "resolvedMessage" TEXT, "resolvedReason" TEXT, "internalNotes" TEXT,
  "buzzTransactionId" TEXT, "entityRemovedAt" TIMESTAMP(3)
);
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

const IMAGE = 1;
const KEY = 'withheld-key';

let db: PGlite;

beforeAll(async () => {
  db = await freshPglite();
  await db.exec(SCHEMA);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterAll(async () => {
  dbHandle.current = null;
  await db.close();
});

/** Each way an owner-queued image can be withheld: none of them is a column of its own row. */
const holds: [string, string][] = [
  [
    'a CSAM-blocked copy on its url',
    `INSERT INTO "Image" (id, url, ingestion, "blockedFor") VALUES (2, '${KEY}', 'Blocked', 'CSAM')`,
  ],
  ['a CSAM hash match', `INSERT INTO "BlockedImage" (hash, reason) VALUES (42, 'CSAM')`],
];

const withheld = async () =>
  (
    await sql<{ w: boolean }>`SELECT ${sql.raw(
      moderatorWithheldSql('i', { csamReview: false })
    )} AS w
      FROM "Image" i WHERE i.id = ${IMAGE}`.execute(dbHandle.current as Kysely<never>)
  ).rows[0].w;

describe.each(holds)('a minor-queue image withheld by %s', (_, hold) => {
  beforeEach(async () => {
    await db.exec(`DELETE FROM "Image"; DELETE FROM "BlockedImage";
      INSERT INTO "Image" (id, url, "userId", "needsReview", ingestion, "nsfwLevel", minor, "pHash")
      VALUES (${IMAGE}, '${KEY}', 7, 'minor', 'Scanned', 8, TRUE, 42);
      ${hold};`);
    expect(await withheld()).toBe(true);
  });

  it.each([
    ['Accept', false],
    ['Accept, not a minor (clears flag)', true],
  ])('stays withheld after %s by a moderator with the grant', async (_, removeMinorFlag) => {
    await acceptImage({ csamReview: true, imageId: IMAGE, userId: 2, removeMinorFlag });
    expect(
      (
        await db.query<{ needsReview: string | null }>(
          `SELECT "needsReview" FROM "Image" WHERE id = ${IMAGE}`
        )
      ).rows[0].needsReview
    ).toBe(null);
    expect(await withheld()).toBe(true);
  });
});
