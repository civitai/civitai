import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

/**
 * Each loosening tag write checks that the image is not withheld from the moderator, then writes in
 * another statement. Here the image is clean at the check and withheld just before the write runs
 * (`flagBefore`), so only the write's own re-check can leave the tag as it was. A write that loosens
 * nothing (an upvote) is the control: the same race lets it through.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({
  db: null as unknown as PGlite,
  flagBefore: null as RegExp | null,
}));

vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.db);
  return { kyselyRead: db, kyselyWrite: db };
});

/** Withholds IMAGE when a statement matching `holder.flagBefore` is about to run. */
async function flagIfWrite(text: string) {
  if (holder.flagBefore?.test(text)) {
    holder.flagBefore = null;
    await holder.db.exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 1`);
  }
}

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

const migration = (name: string) =>
  readFileSync(
    join(process.cwd(), 'packages/civitai-db-schema/prisma/migrations', name, 'migration.sql'),
    'utf8'
  );

const IMAGE = 1;
const TAG = 10;
const MOD = 5;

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
    CREATE TABLE "TagsOnImageVote" (
      "userId" int, "tagId" int, "imageId" int, vote int, "createdAt" timestamp DEFAULT now(),
      applied boolean DEFAULT false, PRIMARY KEY ("userId", "tagId", "imageId")
    );
    ${noDetailsStub(WITHHELD_TABLES_SQL)}
    INSERT INTO "Image" (id, url, "userId") VALUES (${IMAGE}, 'key-a', 7);
    INSERT INTO "Tag" (id, name) VALUES (${TAG}, 'tag');
  `);
  await holder.db.exec(migration('20250303170613_tags_on_image_new'));
  await holder.db.exec(migration('20250414192734_tag_type'));
  await holder.db.exec(migration('20271208140000_tag_source_codes_8_12'));

  const raw = pgliteRaw(holder.db);
  const text = (strings: unknown) =>
    Array.isArray(strings) ? strings.join('?') : (strings as { text: string }).text;
  dbMock.dbWrite.$executeRaw.mockImplementation((async (strings: never, ...values: never[]) => {
    await flagIfWrite(text(strings));
    return raw.executeRaw(strings, ...values);
  }) as never);
}, 60_000);

afterAll(async () => {
  await holder.db?.close();
});

beforeEach(async () => {
  holder.flagBefore = null;
  await holder.db.exec(`
    UPDATE "Image" SET "needsReview" = NULL;
    DELETE FROM "TagsOnImageVote";
    DELETE FROM "TagsOnImageNew";
    INSERT INTO "TagsOnImageVote" ("userId", "tagId", "imageId", vote) VALUES (${MOD}, ${TAG}, ${IMAGE}, 10);
    SELECT upsert_tag_on_image(${IMAGE}, ${TAG}, 'WD14'::"TagSource", 90, true, false, false);
  `);
});

const { addTagVotes, disableTags, removeTagVotes, voteImageTagsAsModerator } = await import(
  '~/server/services/tag.service'
);
const { deleteTagsOnImageNew, upsertTagsOnImageNew } = await import(
  '~/server/services/tagsOnImageNew.service'
);

const vote = async () =>
  (
    await holder.db.query<{ vote: number }>(
      `SELECT vote FROM "TagsOnImageVote" WHERE "userId" = ${MOD} AND "imageId" = ${IMAGE}`
    )
  ).rows[0]?.vote ?? null;
const tag = async () =>
  (
    await holder.db.query<{ disabled: boolean; needsReview: boolean }>(
      `SELECT disabled, "needsReview" FROM "TagsOnImageDetails" WHERE "imageId" = ${IMAGE}`
    )
  ).rows[0] ?? null;

const VOTE_DELETE = /DELETE\s+FROM "TagsOnImageVote"/;
const VOTE_INSERT = /INSERT INTO "TagsOnImageVote"/;
const TAG_UPSERT = /upsert_tag_on_image/;
const TAG_DELETE = /DELETE FROM "TagsOnImageNew"/;

describe('a moderator vote that lowers a tag score', () => {
  const asMod = { userId: MOD, type: 'image' as const, id: IMAGE, tags: [TAG], isModerator: true };

  it('removeTagVotes leaves the vote when the image is withheld before the DELETE', async () => {
    holder.flagBefore = VOTE_DELETE;
    await removeTagVotes(asMod);
    expect(await vote()).toBe(10);
  });

  it('removeTagVotes deletes it for a moderator with the grant', async () => {
    holder.flagBefore = VOTE_DELETE;
    await removeTagVotes({ ...asMod, csamReview: true });
    expect(await vote()).toBeNull();
    expect(holder.flagBefore).toBeNull();
  });

  it('addTagVotes leaves the vote when the image is withheld before the INSERT', async () => {
    holder.flagBefore = VOTE_INSERT;
    await addTagVotes({ ...asMod, vote: -1 });
    expect(await vote()).toBe(10);
  });

  it('addTagVotes writes the downvote for a moderator with the grant', async () => {
    holder.flagBefore = VOTE_INSERT;
    await addTagVotes({ ...asMod, vote: -1, csamReview: true });
    expect(await vote()).toBe(-10);
    expect(holder.flagBefore).toBeNull();
  });

  it('control: the same race lets an upvote through, which loosens nothing', async () => {
    await holder.db.exec(`DELETE FROM "TagsOnImageVote"`);
    holder.flagBefore = VOTE_INSERT;
    dbMock.dbRead.$queryRaw.mockResolvedValueOnce([{ count: 0 }] as never); // not a moderation tag
    await addTagVotes({ ...asMod, vote: 1 });
    expect(await vote()).toBe(10);
    expect(holder.flagBefore).toBeNull();
  });

  it('voteImageTagsAsModerator leaves a removal when the image is withheld before the DELETE', async () => {
    holder.flagBefore = VOTE_DELETE;
    await voteImageTagsAsModerator({
      votes: [{ imageId: IMAGE, tagId: TAG, vote: 0 }],
      userId: MOD,
      csamReview: false,
    });
    expect(await vote()).toBe(10);
  });

  it('voteImageTagsAsModerator removes it for a moderator with the grant', async () => {
    holder.flagBefore = VOTE_DELETE;
    await voteImageTagsAsModerator({
      votes: [{ imageId: IMAGE, tagId: TAG, vote: 0 }],
      userId: MOD,
      csamReview: true,
    });
    expect(await vote()).toBeNull();
    expect(holder.flagBefore).toBeNull();
  });
});

describe('a tag write that can lower the level', () => {
  it('disableTags leaves the tag enabled when the image is withheld before the upsert', async () => {
    holder.flagBefore = TAG_UPSERT;
    dbMock.dbWrite.$queryRaw.mockResolvedValueOnce([{ imageId: IMAGE, tagId: TAG }] as never);
    await disableTags({ tags: [TAG], entityIds: [IMAGE], entityType: 'image', csamReview: false });
    expect(await tag()).toEqual({ disabled: false, needsReview: false });
  });

  it('disableTags disables it for a moderator with the grant', async () => {
    holder.flagBefore = TAG_UPSERT;
    dbMock.dbWrite.$queryRaw.mockResolvedValueOnce([{ imageId: IMAGE, tagId: TAG }] as never);
    await disableTags({ tags: [TAG], entityIds: [IMAGE], entityType: 'image', csamReview: true });
    expect(await tag()).toEqual({ disabled: true, needsReview: false });
    expect(holder.flagBefore).toBeNull();
  });

  it("the job's disable only sends the tag to review when the image is withheld before the upsert", async () => {
    holder.flagBefore = TAG_UPSERT;
    await upsertTagsOnImageNew(
      [{ imageId: IMAGE, tagId: TAG, disabled: true, needsReview: false }],
      { withheld: { csamReview: false, then: 'review' } }
    );
    expect(await tag()).toEqual({ disabled: false, needsReview: true });
  });

  it("the job's disable disables the tag for a caller with the grant", async () => {
    holder.flagBefore = TAG_UPSERT;
    await upsertTagsOnImageNew(
      [{ imageId: IMAGE, tagId: TAG, disabled: true, needsReview: false }],
      { withheld: { csamReview: true, then: 'review' } }
    );
    expect(await tag()).toEqual({ disabled: true, needsReview: false });
    expect(holder.flagBefore).toBeNull();
  });

  it("the job's disable disables the tag on an image that stays clean", async () => {
    await upsertTagsOnImageNew(
      [{ imageId: IMAGE, tagId: TAG, disabled: true, needsReview: false }],
      { withheld: { csamReview: false, then: 'review' } }
    );
    expect(await tag()).toEqual({ disabled: true, needsReview: false });
  });

  it("the job's delete leaves the tag when the image is withheld before the DELETE", async () => {
    holder.flagBefore = TAG_DELETE;
    await deleteTagsOnImageNew([{ imageId: IMAGE, tagId: TAG }], undefined, {
      withheld: { csamReview: false },
    });
    expect(await tag()).not.toBeNull();
  });

  it('control: a delete without the fence goes through the same race', async () => {
    holder.flagBefore = TAG_DELETE;
    await deleteTagsOnImageNew([{ imageId: IMAGE, tagId: TAG }]);
    expect(await tag()).toBeNull();
    expect(holder.flagBefore).toBeNull();
  });
});
