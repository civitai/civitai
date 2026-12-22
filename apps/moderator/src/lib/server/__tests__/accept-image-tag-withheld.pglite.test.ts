import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import { raceBeforeTagWrite } from './tag-write-race.harness';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

/**
 * An accept lifts the image, then disables its tags held for review in another statement. Here the
 * image is withheld just before that tag write runs, so only the write's own re-check can leave the
 * tag as it was.
 */

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle, race } = vi.hoisted(() => ({
  dbHandle: { current: null as unknown },
  race: { sql: null as string | null },
}));

vi.mock('../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));
// Process boundaries: Redis (tag rules cache), Meilisearch, the CDN and the reindex queues.
vi.mock('../redis', () => ({ getRedis: () => ({ get: async () => '[]' }) }));
vi.mock('../search-index', () => ({ syncSearchIndex: vi.fn(), syncSearchIndexBulk: vi.fn() }));
vi.mock('../cache', () => ({ bustImageTagCaches: vi.fn(async () => undefined) }));
vi.mock('../thumbnail-cache', () => ({ invalidateThumbnails: vi.fn(async () => undefined) }));
vi.mock('../profile-picture-cache', () => ({ bustProfilePictures: vi.fn(async () => undefined) }));
vi.mock('../image-models-reindex', () => ({
  queueDocumentsForImageMinorChanges: vi.fn(async () => undefined),
}));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$app/server', () => ({ getRequestEvent: vi.fn() }));

const { acceptImage } = await import('../image-moderation.service');

const migration = (name: string) =>
  readFileSync(
    fileURLToPath(
      new URL(
        `../../../../../../packages/civitai-db-schema/prisma/migrations/${name}/migration.sql`,
        import.meta.url
      )
    ),
    'utf8'
  );

const IMAGE = 100;
const TAG = 10;

// Withholds image 100 (a CSAM block on a copy at its url).
const WITHHOLD = `INSERT INTO "Image" (id, url, ingestion, "blockedFor", "nsfwLevel") VALUES (999, 'key-100', 'Blocked', 'CSAM', 32)`;

let pg: PGlite;

beforeAll(async () => {
  pg = await freshPglite();
  await pg.exec(CSAM_LINK_TABLES_SQL);
  await pg.exec(WITHHELD_TABLES_SQL.replace(/CREATE TABLE "TagsOnImageDetails"[^;]*;/, ''));
  await pg.exec(`
    CREATE TYPE "TagSource" AS ENUM ('User', 'Rekognition', 'WD14', 'Computed', 'ImageHash', 'MinorDetection');
    CREATE DOMAIN "ImageIngestionStatus" AS TEXT;
    CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Model');
    CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
    ALTER TABLE "User" ADD "deletedAt" TIMESTAMP, ADD "bannedAt" TIMESTAMP;
    CREATE TABLE "Image" (
      id INTEGER PRIMARY KEY, url TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'image',
      "nsfwLevel" INTEGER NOT NULL DEFAULT 16, "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT false,
      ingestion TEXT NOT NULL DEFAULT 'Scanned', "blockedFor" TEXT, "needsReview" TEXT,
      "userId" INTEGER NOT NULL DEFAULT 5, "postId" INTEGER, "pHash" BIGINT, minor BOOLEAN NOT NULL DEFAULT false,
      metadata JSONB NOT NULL DEFAULT '{}', "acceptableMinor" BOOLEAN NOT NULL DEFAULT false, poi BOOLEAN NOT NULL DEFAULT false,
      "scanJobs" JSONB, "tosViolation" BOOLEAN NOT NULL DEFAULT false, "updatedAt" TIMESTAMP(3), "scannedAt" TIMESTAMP(3)
    );
    CREATE TABLE "Tag" (id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'Moderation', "nsfwLevel" INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE "ImageTagForReview" ("imageId" INTEGER NOT NULL, "tagId" INTEGER NOT NULL, PRIMARY KEY ("imageId", "tagId"));
    CREATE TABLE "ModActivity" (
      id SERIAL PRIMARY KEY, "userId" INTEGER, "entityType" TEXT, "entityId" INTEGER, activity TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now()
    );
    CREATE TABLE "ModerationRule" ("id" INTEGER PRIMARY KEY, "action" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
    CREATE TABLE "ModerationRuleVersion" ("ruleId" INTEGER, "action" TEXT);
    CREATE TABLE "JobQueue" ("type" TEXT, "entityType" TEXT, "entityId" INTEGER, "data" JSONB,
      PRIMARY KEY ("entityType", "entityId", "type"));
    CREATE TABLE "Appeal" (
      "id" SERIAL PRIMARY KEY, "userId" INTEGER NOT NULL, "entityType" "EntityType" NOT NULL,
      "entityId" INTEGER NOT NULL, "status" "AppealStatus" NOT NULL DEFAULT 'Pending',
      "resolvedBy" INTEGER, "resolvedAt" TIMESTAMP(3), "resolvedMessage" TEXT, "resolvedReason" TEXT,
      "internalNotes" TEXT, "buzzTransactionId" TEXT, "entityRemovedAt" TIMESTAMP(3)
    );
  `);
  await pg.exec(migration('20250303170613_tags_on_image_new'));
  await pg.exec(migration('20270105120000_update_nsfw_levels_new_judge_rating_floor'));
  const racing = raceBeforeTagWrite(pg, race);
  dbHandle.current = new Kysely<DB>({ dialect: pgliteDialect(racing) });
});

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  race.sql = null;
  await pg.exec(`
    TRUNCATE "TagsOnImageNew", "Image", "Tag", "ModActivity", "ImageTagForReview";
    INSERT INTO "Tag" VALUES (${TAG}, 'flagged', 'Moderation', 16);
    INSERT INTO "Image" (id, url, "needsReview") VALUES (${IMAGE}, 'key-100', 'tag');
    INSERT INTO "ImageTagForReview" VALUES (${IMAGE}, ${TAG});
    SELECT upsert_tag_on_image(${IMAGE}, ${TAG}, NULL, NULL, NULL, NULL, true);
  `);
});

const tagRow = async () =>
  (
    await pg.query<{ disabled: boolean; needsReview: boolean }>(
      `SELECT disabled, "needsReview" FROM "TagsOnImageDetails" WHERE "imageId" = ${IMAGE} AND "tagId" = ${TAG}`
    )
  ).rows[0];

const heldTags = async () => (await pg.query(`SELECT * FROM "ImageTagForReview"`)).rows;

const accept = (csamReview: boolean) => acceptImage({ imageId: IMAGE, userId: 2, csamReview });

describe("acceptImage, disabling the image's tags held for review", () => {
  it('leaves the tag flagged and held for review when the image is withheld before the tag write', async () => {
    race.sql = WITHHOLD;
    await accept(false);
    expect(race.sql).toBeNull();
    expect(await heldTags()).toEqual([{ imageId: IMAGE, tagId: TAG }]);
    expect(await tagRow()).toEqual({ disabled: false, needsReview: true });
  });

  it('puts the image back in review when the tag it keeps blocks it', async () => {
    await pg.exec(`UPDATE "Tag" SET "nsfwLevel" = 32 WHERE id = ${TAG}`);
    race.sql = WITHHOLD;
    await accept(false);
    expect(race.sql).toBeNull();
    const { rows } = await pg.query(
      `SELECT "nsfwLevel", "needsReview" FROM "Image" WHERE id = ${IMAGE}`
    );
    expect(rows).toEqual([{ nsfwLevel: 32, needsReview: 'tag' }]);
  });

  it('disables it for a moderator with the grant, under the same race', async () => {
    race.sql = WITHHOLD;
    await accept(true);
    expect(race.sql).toBeNull();
    expect(await tagRow()).toEqual({ disabled: true, needsReview: false });
  });

  it('disables it on an image that stays clean', async () => {
    await accept(false);
    expect(await heldTags()).toEqual([]);
    expect(await tagRow()).toEqual({ disabled: true, needsReview: false });
  });
});
