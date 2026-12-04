import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Caches from '~/server/redis/caches';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

/**
 * An unblock disables the image's tags held for review after its UPDATE, in another statement. Here
 * the image is withheld just before that tag write runs (`flagBefore`), so only the write's own
 * re-check can leave the tag as it was. The UPDATE is faked to return the row it lifted: its own
 * fence is covered in image-block-appeal-flag.behavior.test.ts.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({
  db: null as unknown as PGlite,
  flagBefore: null as RegExp | null,
}));

const IMAGE = 1;
const TAG = 10;
const MOD = 5;
const TAG_UPSERT = /upsert_tag_on_image/;

/** Withholds IMAGE when a statement matching `holder.flagBefore` is about to run. */
async function flagIfWrite(text: string) {
  if (holder.flagBefore?.test(text)) {
    holder.flagBefore = null;
    await holder.db.exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = ${IMAGE}`);
  }
}

vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.db);
  return { kyselyRead: db, kyselyWrite: db };
});
vi.mock('~/server/db/pgDb', () => ({
  pgDbRead: {},
  pgDbReadLong: {},
  pgDbWrite: {
    query: async (text: string) => {
      await flagIfWrite(text);
      return holder.db.query(text);
    },
  },
}));
vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof Caches>();
  return {
    ...actual,
    refreshThumbnailCache: vi.fn(() => Promise.resolve()),
    imageMetadataCache: { ...actual.imageMetadataCache, refresh: vi.fn(() => Promise.resolve()) },
    profilePictureCache: { ...actual.profilePictureCache, refresh: vi.fn(async () => undefined) },
    userBasicCache: { ...actual.userBasicCache, refresh: vi.fn(async () => undefined) },
  };
});

const migration = (name: string) =>
  readFileSync(
    join(process.cwd(), 'packages/civitai-db-schema/prisma/migrations', name, 'migration.sql'),
    'utf8'
  );

beforeAll(async () => {
  holder.db = new PGlite();
  // The rule reads the real TagsOnImageDetails view the migrations below define, not its stub.
  const noDetailsStub = (sql: string) => sql.replace(/CREATE TABLE "TagsOnImageDetails"[^;]*;/, '');
  await holder.db.exec(noDetailsStub(CSAM_LINK_TABLES_SQL));
  await holder.db.exec(`
    CREATE TYPE "TagSource" AS ENUM ('User', 'Rekognition', 'WD14', 'Computed', 'ImageHash', 'Hive',
      'MinorDetection', 'HiveDemographics', 'SpineRating', 'AiRecognition', 'AnimeRecognition');
    CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, url text NOT NULL, type "MediaType" NOT NULL DEFAULT 'image',
      ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned', "needsReview" text,
      "blockedFor" text, "userId" int NOT NULL, "pHash" bigint, "postId" int
    );
    CREATE TABLE "Tag" (id int PRIMARY KEY, name text NOT NULL, "nsfwLevel" int NOT NULL DEFAULT 1);
    ${noDetailsStub(WITHHELD_TABLES_SQL)}
    INSERT INTO "Image" (id, url, "userId") VALUES (${IMAGE}, 'key-a', 7);
    INSERT INTO "Tag" (id, name) VALUES (${TAG}, 'tag');
  `);
  await holder.db.exec(migration('20250303170613_tags_on_image_new'));
  await holder.db.exec(migration('20250414192734_tag_type'));
  await holder.db.exec(migration('20271208140000_tag_source_codes_8_12'));
}, 60_000);

afterAll(async () => {
  await holder.db?.close();
});

beforeEach(async () => {
  holder.flagBefore = null;
  await holder.db.exec(`
    UPDATE "Image" SET "needsReview" = NULL;
    DELETE FROM "TagsOnImageNew";
    SELECT upsert_tag_on_image(${IMAGE}, ${TAG}, 'WD14'::"TagSource", 90, true, false, false);
  `);
  dbMock.dbRead.image.findMany.mockResolvedValue([
    {
      id: IMAGE,
      userId: 7,
      pHash: null,
      postId: null,
      nsfwLevel: 4,
      blockedFor: 'tos',
      needsReview: null,
    },
  ] as never);
  // The unblock UPDATE lifts the row; the tag held for review is read back; nothing is CSAM.
  dbMock.dbWrite.$queryRaw.mockImplementation((async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('AS "keptBlocked"')) return [{ id: IMAGE, keptBlocked: false }];
    if (text.includes('FROM "ImageTagForReview"')) return [{ imageId: IMAGE, tagId: TAG }];
    return [];
  }) as never);
});

const { handleUnblockImages } = await import('~/server/services/image.service');

const tag = async () =>
  (
    await holder.db.query<{ disabled: boolean }>(
      `SELECT disabled FROM "TagsOnImageDetails" WHERE "imageId" = ${IMAGE}`
    )
  ).rows[0] ?? null;

const unblock = (csamReview: boolean) =>
  handleUnblockImages({ ids: [IMAGE], moderatorId: MOD, csamReview } as never).catch(() => null);

describe("handleUnblockImages, disabling the image's tags held for review", () => {
  it('leaves the tag when the image is withheld before the tag write', async () => {
    holder.flagBefore = TAG_UPSERT;
    await unblock(false);
    expect(holder.flagBefore).toBeNull();
    expect(await tag()).toEqual({ disabled: false });
  });

  it('disables it for a moderator with the grant, under the same race', async () => {
    holder.flagBefore = TAG_UPSERT;
    await unblock(true);
    expect(holder.flagBefore).toBeNull();
    expect(await tag()).toEqual({ disabled: true });
  });

  it('disables it on an image that stays clean', async () => {
    await unblock(false);
    expect(await tag()).toEqual({ disabled: true });
  });
});
