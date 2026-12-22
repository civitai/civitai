import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { minorRelatedTagIds } from '@civitai/shared';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import { raceBeforeTagWrite } from './tag-write-race.harness';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

// Policy (civitai/civitai#11949): a moderator's ruling that an image does not show a minor also disables its minor-related
// tags (disabled, not deleted). A ruling that keeps the flag leaves them.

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
const MINOR_TAG = minorRelatedTagIds[0];
const OTHER_TAG = 1;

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
      id SERIAL PRIMARY KEY, "userId" INTEGER, "entityType" TEXT, "entityId" INTEGER, activity TEXT NOT NULL, details JSONB,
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
  dbHandle.current = new Kysely<DB>({ dialect: pgliteDialect(raceBeforeTagWrite(pg, race)) });
});

afterAll(async () => {
  await pg?.close();
});

const seed = async ({
  nsfwLevel,
  acceptableMinor = false,
  minor = true,
}: {
  nsfwLevel: number;
  acceptableMinor?: boolean;
  minor?: boolean;
}) => {
  await pg.exec(`
    TRUNCATE "TagsOnImageNew", "Image", "Tag", "ModActivity", "ImageTagForReview";
    INSERT INTO "Tag" (id, name) VALUES (${MINOR_TAG}, 'minor-related'), (${OTHER_TAG}, 'other');
    INSERT INTO "Image" (id, url, "needsReview", minor, "nsfwLevel", "acceptableMinor")
    VALUES (${IMAGE}, 'key-100', 'minor', ${minor}, ${nsfwLevel}, ${acceptableMinor});
    SELECT upsert_tag_on_image(${IMAGE}, ${MINOR_TAG}, 'WD14'::"TagSource", 90, true, false, false);
    SELECT upsert_tag_on_image(${IMAGE}, ${OTHER_TAG}, 'WD14'::"TagSource", 90, true, false, false);
  `);
};

/** The undo rows a ruling's tag disable wrote. */
const undoRows = async () =>
  (
    await pg.query<{ userId: number; details: { kind: string; tags: { tagId: number }[] } }>(
      `SELECT "userId", details FROM "ModActivity" WHERE activity = 'minorTagsDisabled'`
    )
  ).rows.map((row) => ({
    userId: row.userId,
    kind: row.details.kind,
    tagIds: row.details.tags.map((tag) => tag.tagId),
  }));

/** Each tag on the image and whether it is disabled. */
const tags = async () =>
  Object.fromEntries(
    (
      await pg.query<{ tagId: number; disabled: boolean }>(
        `SELECT "tagId", disabled FROM "TagsOnImageDetails" WHERE "imageId" = ${IMAGE}`
      )
    ).rows.map((row) => [row.tagId, row.disabled])
  );

const accept = (removeMinorFlag: boolean) =>
  acceptImage({ imageId: IMAGE, userId: 2, csamReview: false, removeMinorFlag });

describe('a minor-queue accept', () => {
  it('that clears the flag disables the minor-related tags and leaves the others', async () => {
    await seed({ nsfwLevel: 1 });
    await accept(true);
    expect(await tags()).toEqual({ [MINOR_TAG]: true, [OTHER_TAG]: false });
    expect(await undoRows()).toEqual([{ userId: 2, kind: 'explicit', tagIds: [MINOR_TAG] }]);
  });

  it('of an R+ image, which leaves the queue unflagged, disables them too', async () => {
    await seed({ nsfwLevel: 16 });
    await accept(false);
    expect(await tags()).toEqual({ [MINOR_TAG]: true, [OTHER_TAG]: false });
    expect(await undoRows()).toEqual([{ userId: 2, kind: 'implicit', tagIds: [MINOR_TAG] }]);
  });

  it('of an image already unflagged, which stays unflagged, disables them', async () => {
    await seed({ nsfwLevel: 16, minor: false });
    await accept(false);
    expect(await tags()).toEqual({ [MINOR_TAG]: true, [OTHER_TAG]: false });
    expect(await undoRows()).toEqual([{ userId: 2, kind: 'implicit', tagIds: [MINOR_TAG] }]);
  });

  it('that keeps the flag leaves them', async () => {
    await seed({ nsfwLevel: 1 });
    await accept(false);
    expect(await tags()).toEqual({ [MINOR_TAG]: false, [OTHER_TAG]: false });
  });

  it('leaves them on an image a moderator marked a realistic depiction of a minor', async () => {
    await seed({ nsfwLevel: 1, acceptableMinor: true });
    await accept(true);
    expect(await tags()).toEqual({ [MINOR_TAG]: false, [OTHER_TAG]: false });
  });

  it('leaves them on an image withheld from moderators, even when the ruling moderator has the grant', async () => {
    await seed({ nsfwLevel: 1 });
    await pg.exec(
      `INSERT INTO "Image" (id, url, ingestion, "blockedFor") VALUES (101, 'key-100', 'Blocked', 'CSAM')`
    );
    await acceptImage({ imageId: IMAGE, userId: 2, csamReview: true, removeMinorFlag: true });
    expect(await tags()).toEqual({ [MINOR_TAG]: false, [OTHER_TAG]: false });
    expect(await undoRows()).toEqual([]);
  });

  it('leaves them, with no undo row, on an image withheld just before the tag write', async () => {
    await seed({ nsfwLevel: 1 });
    race.sql = `INSERT INTO "Image" (id, url, ingestion, "blockedFor") VALUES (101, 'key-100', 'Blocked', 'CSAM')`;
    await accept(true);
    expect(race.sql).toBeNull();
    expect(await tags()).toEqual({ [MINOR_TAG]: false, [OTHER_TAG]: false });
    expect(await undoRows()).toEqual([]);
  });

  it('that clears the flag still succeeds when the tag disable fails', async () => {
    await seed({ nsfwLevel: 1 });
    // The disable's read of the tags' prior attributes fails.
    await pg.exec(`ALTER TABLE "TagsOnImageNew" RENAME COLUMN attributes TO attributes_gone`);
    try {
      await accept(true);
    } finally {
      await pg.exec(`ALTER TABLE "TagsOnImageNew" RENAME COLUMN attributes_gone TO attributes`);
    }
    expect((await pg.query(`SELECT minor FROM "Image" WHERE id = ${IMAGE}`)).rows).toEqual([
      { minor: false },
    ]);
    expect(await tags()).toEqual({ [MINOR_TAG]: false, [OTHER_TAG]: false });
  });
});
