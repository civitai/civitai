import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { minorRelatedTagIds } from '@civitai/shared';
import type * as Caches from '~/server/redis/caches';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { IMAGE_WRITE_TABLES_SQL, withholdImageSql } from '~/__tests__/pglite-image-writes';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

// Policy (civitai/civitai#11949): a moderator's ruling that an image does not show a minor also disables its minor-related
// tags (disabled, not deleted). A ruling that keeps the flag leaves them.

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));

vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.db);
  return { kyselyRead: db, kyselyWrite: db };
});
vi.mock('~/server/db/pgDb', () => ({
  pgDbRead: {},
  pgDbReadLong: {},
  pgDbWrite: { query: (text: string) => holder.db.query(text) },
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

const IMAGE = 1;
const MINOR_TAG = minorRelatedTagIds[0];
const OTHER_TAG = 1;
const MOD = 5;

const migration = (name: string) =>
  readFileSync(
    join(process.cwd(), 'packages/civitai-db-schema/prisma/migrations', name, 'migration.sql'),
    'utf8'
  );
// The migrations define the real TagsOnImageDetails view; drop the shared schema's stub of it.
const noDetailsStub = (sql: string) => sql.replace(/^[^;\n]*"TagsOnImageDetails"[^;]*;/gm, '');

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(noDetailsStub(IMAGE_WRITE_TABLES_SQL));
  await holder.db.exec(`
    CREATE TYPE "TagSource" AS ENUM ('User', 'Rekognition', 'WD14', 'Computed', 'ImageHash', 'Hive',
      'MinorDetection', 'HiveDemographics', 'SpineRating', 'AiRecognition', 'AnimeRecognition');
    CREATE TABLE "Tag" (id int PRIMARY KEY, name text NOT NULL, "nsfwLevel" int NOT NULL DEFAULT 1);
    INSERT INTO "Tag" (id, name) VALUES (${MINOR_TAG}, 'minor-related'), (${OTHER_TAG}, 'other');
    CREATE TABLE "ModActivity" (id serial PRIMARY KEY, "userId" int, "entityType" text,
      activity text, "entityId" int, details jsonb, "createdAt" timestamp NOT NULL DEFAULT now());
    ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS "scanJobs" jsonb;
    DO $$ BEGIN CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Model');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
    CREATE TABLE "Appeal" ("entityType" "EntityType", "entityId" int, status "AppealStatus");
    CREATE TABLE "ModerationRule" (id int PRIMARY KEY, action text NOT NULL, "enabled" boolean NOT NULL DEFAULT true);
    CREATE TABLE "ModerationRuleVersion" (id serial PRIMARY KEY, "ruleId" int NOT NULL, action text NOT NULL);
    CREATE DOMAIN "JobQueueType" AS text;
    CREATE TABLE "JobQueue" (type text, "entityType" "EntityType", "entityId" int);
  `);
  await holder.db.exec(migration('20250303170613_tags_on_image_new'));
  await holder.db.exec(migration('20250414192734_tag_type'));
  await holder.db.exec(migration('20271208140000_tag_source_codes_8_12'));
  const raw = pgliteRaw(holder.db);
  // Only the flag writes and the tag reads reach the database: the other follow-ups read tables
  // this schema lacks.
  const passes =
    /UPDATE "Image"|FROM "TagsOnImageDetails" t|SELECT id FROM "Image"|FROM "ModActivity" ma/;
  dbMock.dbWrite.$queryRaw.mockImplementation(((s: TemplateStringsArray, ...v: unknown[]) =>
    passes.test(s.join('') + v.map((x) => (x as { sql?: string })?.sql ?? '').join(''))
      ? raw.queryRaw(s, ...v)
      : Promise.resolve([])) as never);
  dbMock.dbWrite.$executeRaw.mockImplementation(((s: TemplateStringsArray, ...v: unknown[]) =>
    /INSERT INTO "ModActivity"/.test(s.join(''))
      ? raw.executeRaw(s, ...v)
      : Promise.resolve(0)) as never);
});

const seed = async (cols: { minor: boolean; nsfwLevel?: number; needsReview?: string | null }) => {
  await holder.db.exec(`
    DELETE FROM "Image"; DELETE FROM "TagsOnImageNew"; DELETE FROM "ModActivity";
    INSERT INTO "Image" (id, url, minor, "nsfwLevel", "needsReview")
    VALUES (${IMAGE}, 'a', ${cols.minor}, ${cols.nsfwLevel ?? 4}, ${
    cols.needsReview ? `'${cols.needsReview}'` : 'NULL'
  });
    SELECT upsert_tag_on_image(${IMAGE}, ${MINOR_TAG}, 'WD14'::"TagSource", 90, true, false, false);
    SELECT upsert_tag_on_image(${IMAGE}, ${OTHER_TAG}, 'WD14'::"TagSource", 90, true, false, false);
  `);
};

/** The undo rows a ruling's tag disable wrote. */
const undoRows = async () =>
  (
    await holder.db.query<{
      userId: number;
      details: { kind: string; rulingModeratorId?: number; tags: { tagId: number }[] };
    }>(`SELECT "userId", details FROM "ModActivity" WHERE activity = 'minorTagsDisabled'`)
  ).rows.map((row) => ({
    userId: row.userId,
    kind: row.details.kind,
    ...(row.details.rulingModeratorId && { rulingModeratorId: row.details.rulingModeratorId }),
    tagIds: row.details.tags.map((tag) => tag.tagId),
  }));

/** Each tag on the image and whether it is disabled. */
const tags = async () =>
  Object.fromEntries(
    (
      await holder.db.query<{ tagId: number; disabled: boolean }>(
        `SELECT "tagId", disabled FROM "TagsOnImageDetails" WHERE "imageId" = ${IMAGE}`
      )
    ).rows.map((row) => [row.tagId, row.disabled])
  );

const { updateImagesFlag, toggleImageFlag, handleUnblockImages } = await import(
  '~/server/services/image.service'
);

describe('a moderator flag write (update-image-flag, the image menu toggle)', () => {
  beforeEach(() => seed({ minor: true }));

  it('minor:false disables the minor-related tags and leaves the others', async () => {
    await updateImagesFlag({
      ids: [IMAGE],
      flag: 'minor',
      value: false,
      withheldFor: { csamReview: false },
      moderatorId: MOD,
    });
    expect(await tags()).toEqual({ [MINOR_TAG]: true, [OTHER_TAG]: false });
    expect(await undoRows()).toEqual([{ userId: MOD, kind: 'explicit', tagIds: [MINOR_TAG] }]);
  });

  it('minor:false disables every tag in the minor-related set', async () => {
    await holder.db.exec(`
      INSERT INTO "Tag" (id, name) SELECT unnest(ARRAY[${minorRelatedTagIds}]), 'minor-related'
      ON CONFLICT DO NOTHING;
      ${minorRelatedTagIds
        .map(
          (id) =>
            `SELECT upsert_tag_on_image(${IMAGE}, ${id}, 'WD14'::"TagSource", 90, true, false, false);`
        )
        .join('\n')}
    `);
    await updateImagesFlag({ ids: [IMAGE], flag: 'minor', value: false, moderatorId: MOD });
    expect(await tags()).toEqual({
      ...Object.fromEntries(minorRelatedTagIds.map((id) => [id, true])),
      [OTHER_TAG]: false,
    });
  });

  it('a write with no moderator leaves them', async () => {
    await updateImagesFlag({ ids: [IMAGE], flag: 'minor', value: false });
    expect(await tags()).toEqual({ [MINOR_TAG]: false, [OTHER_TAG]: false });
  });

  it('the image menu toggle clearing the flag disables them too', async () => {
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ minor: true } as never);
    await toggleImageFlag({ id: IMAGE, flag: 'minor', csamReview: false, moderatorId: MOD });
    expect(await tags()).toEqual({ [MINOR_TAG]: true, [OTHER_TAG]: false });
  });

  it('minor:true leaves them', async () => {
    await seed({ minor: false });
    await updateImagesFlag({ ids: [IMAGE], flag: 'minor', value: true, moderatorId: MOD });
    expect(await tags()).toEqual({ [MINOR_TAG]: false, [OTHER_TAG]: false });
  });

  it('leaves them on an image a moderator marked a realistic depiction of a minor', async () => {
    await holder.db.exec(`UPDATE "Image" SET "acceptableMinor" = true`);
    await updateImagesFlag({ ids: [IMAGE], flag: 'minor', value: false, moderatorId: MOD });
    expect(await tags()).toEqual({ [MINOR_TAG]: false, [OTHER_TAG]: false });
  });

  it('leaves them on an image withheld from the moderator', async () => {
    await holder.db.exec(withholdImageSql(IMAGE));
    // Cleared without the fence, as a moderator with the grant would; the tag write keeps its own.
    await updateImagesFlag({ ids: [IMAGE], flag: 'minor', value: false, moderatorId: MOD });
    expect(await tags()).toEqual({ [MINOR_TAG]: false, [OTHER_TAG]: false });
    expect(await undoRows()).toEqual([]);
  });

  it('a failed tag disable does not fail the flag write', async () => {
    const query = dbMock.dbWrite.$queryRaw.getMockImplementation();
    dbMock.dbWrite.$queryRaw.mockImplementation(((s: TemplateStringsArray, ...v: unknown[]) =>
      v.some((x) => /JOIN "TagsOnImageNew" n/.test((x as { sql?: string })?.sql ?? ''))
        ? Promise.reject(new Error('tag read failed'))
        : query!(s, ...v)) as never);
    try {
      await expect(
        updateImagesFlag({ ids: [IMAGE], flag: 'minor', value: false, moderatorId: MOD })
      ).resolves.toEqual([IMAGE]);
    } finally {
      dbMock.dbWrite.$queryRaw.mockImplementation(query as never);
    }
    expect(await tags()).toEqual({ [MINOR_TAG]: false, [OTHER_TAG]: false });
    expect((await holder.db.query(`SELECT minor FROM "Image" WHERE id = ${IMAGE}`)).rows).toEqual([
      { minor: false },
    ]);
  });
});

describe('a restore out of the minor queue (restore-images)', () => {
  const unblock = (removeMinorFlag: boolean, needsReview = 'minor') => {
    dbMock.dbRead.image.findMany.mockResolvedValue([
      {
        id: IMAGE,
        userId: 1,
        pHash: null,
        postId: null,
        nsfwLevel: 1,
        blockedFor: null,
        needsReview,
      },
    ] as never);
    return handleUnblockImages({
      ids: [IMAGE],
      minorRulingModeratorId: MOD,
      csamReview: false,
      removeMinorFlag,
    });
  };

  it('a ruling that clears the flag disables the minor-related tags', async () => {
    await seed({ minor: true, nsfwLevel: 1, needsReview: 'minor' });
    await unblock(true);
    expect(await tags()).toEqual({ [MINOR_TAG]: true, [OTHER_TAG]: false });
    expect(await undoRows()).toEqual([{ userId: MOD, kind: 'explicit', tagIds: [MINOR_TAG] }]);
  });

  it('an accept of an image already unflagged, which stays unflagged, disables them', async () => {
    await seed({ minor: false, nsfwLevel: 16, needsReview: 'minor' });
    await unblock(false);
    expect(await tags()).toEqual({ [MINOR_TAG]: true, [OTHER_TAG]: false });
    expect(await undoRows()).toEqual([{ userId: MOD, kind: 'implicit', tagIds: [MINOR_TAG] }]);
  });

  it('a ruling that keeps the flag leaves them', async () => {
    await seed({ minor: true, nsfwLevel: 1, needsReview: 'minor' });
    await unblock(false);
    expect(await tags()).toEqual({ [MINOR_TAG]: false, [OTHER_TAG]: false });
  });

  it('a restore out of another queue leaves them on an unflagged image', async () => {
    await seed({ minor: false, nsfwLevel: 1, needsReview: 'tag' });
    await unblock(false, 'tag');
    expect(await tags()).toEqual({ [MINOR_TAG]: false, [OTHER_TAG]: false });
    expect(await undoRows()).toEqual([]);
  });
});

const { default: backfill } = await import(
  '~/server/api-routes/admin/temp/backfill-minor-ruling-tags'
);

describe('the backfill of images ruled not a minor before the ruling disabled their tags', () => {
  const run = (query: Record<string, string>) => {
    let body: unknown;
    const res = {
      status: () => res,
      json(payload: unknown) {
        body = payload;
        return res;
      },
      setHeader: () => res,
      end: () => res,
      on: () => res,
    };
    const req = { method: 'GET', headers: {}, query: { token: 'test-webhook-token', ...query } };
    return (backfill as (req: unknown, res: unknown) => Promise<unknown>)(req, res).then(
      () => body as { images: number; byRuling: Record<string, { images: number }> }
    );
  };
  /** Images, each unflagged now with a live minor-related tag. */
  const seedImages = async (ids: number[]) => {
    await holder.db.exec(`
      DELETE FROM "Image"; DELETE FROM "TagsOnImageNew"; DELETE FROM "ModActivity";
      ${ids
        .map(
          (id) => `
        INSERT INTO "Image" (id, url, minor, "nsfwLevel") VALUES (${id}, 'a', false, 4);
        SELECT upsert_tag_on_image(${id}, ${MINOR_TAG}, 'WD14'::"TagSource", 90, true, false, false);`
        )
        .join('')}
    `);
  };
  const ruling = (
    id: number,
    userId: number,
    activity: string,
    minutesAgo: number,
    details: object = {}
  ) =>
    holder.db.exec(`
      INSERT INTO "ModActivity" ("userId", "entityType", "entityId", activity, details, "createdAt")
      VALUES (${userId}, 'image', ${id}, '${activity}', '${JSON.stringify(details)}',
        now() - interval '${minutesAgo} minutes')
    `);
  const disabledImages = async () =>
    (
      await holder.db.query<{ imageId: number }>(
        `SELECT "imageId" FROM "TagsOnImageDetails" WHERE "tagId" = ${MINOR_TAG} AND disabled
         ORDER BY "imageId"`
      )
    ).rows.map((row) => row.imageId);

  it('a dry run reports the images and writes nothing', async () => {
    await seedImages([11]);
    await ruling(11, MOD, 'clearMinor', 10);
    expect(await run({})).toMatchObject({ images: 1, byRuling: { clearMinor: { images: 1 } } });
    expect(await disabledImages()).toEqual([]);
  });

  it('disables the tags, with a system undo row naming the newest ruling moderator', async () => {
    await seedImages([11]);
    await ruling(11, 7, 'minor:false', 20);
    await ruling(11, MOD, 'minorQueueAccept', 10, { minor: false });
    await run({ dryRun: 'false', limit: '10' });
    expect(await disabledImages()).toEqual([11]);
    expect(await undoRows()).toEqual([
      { userId: -1, kind: 'backfill', rulingModeratorId: MOD, tagIds: [MINOR_TAG] },
    ]);
  });

  it('refuses a write run without a limit', async () => {
    await seedImages([11]);
    await ruling(11, MOD, 'clearMinor', 10);
    expect(await run({ dryRun: 'false' })).toMatchObject({ ok: false });
    expect(await disabledImages()).toEqual([]);
  });

  it('skips an image a moderator ruled a minor after the not-a-minor ruling', async () => {
    await seedImages([11]);
    await ruling(11, MOD, 'clearMinor', 20);
    await ruling(11, MOD, 'minorQueueAccept', 10, { minor: true });
    expect(await run({ dryRun: 'false', limit: '10' })).toMatchObject({ images: 0 });
    expect(await disabledImages()).toEqual([]);
  });

  // The backfill skips what standingMinorClearSql does not count as cleared (civitai/civitai#12241).
  it.each([
    ['a kept ruling at the same time', 'minorQueueAccept', { minor: true }, '00:00:00'],
    ["the owner's own flag after it", 'minor:true', { by: 'owner' }, '00:00:01'],
  ])('skips a not-a-minor ruling ended by %s', async (_, activity, details, at) => {
    await seedImages([11]);
    await holder.db.exec(`
      INSERT INTO "ModActivity" ("userId", "entityType", "entityId", activity, details, "createdAt")
      VALUES (${MOD}, 'image', 11, 'clearMinor', '{}', '2026-01-01T00:00:00Z'),
        (${MOD}, 'image', 11, '${activity}', '${JSON.stringify(details)}', '2026-01-01T${at}Z')
    `);
    expect(await run({ dryRun: 'false', limit: '10' })).toMatchObject({ images: 0 });
    expect(await disabledImages()).toEqual([]);
  });

  it('skips an image withheld from moderators', async () => {
    await seedImages([11]);
    await holder.db.exec(withholdImageSql(11));
    await ruling(11, MOD, 'clearMinor', 10);
    expect(await run({ dryRun: 'false', limit: '10' })).toMatchObject({ images: 0 });
    expect(await disabledImages()).toEqual([]);
    expect(await undoRows()).toEqual([]);
  });

  it('skips an owner clearing their own flag', async () => {
    await seedImages([11]);
    await ruling(11, 1, 'minor:false', 10, { by: 'owner' });
    expect(await run({ dryRun: 'false', limit: '10' })).toMatchObject({ images: 0 });
  });

  it('writes at most `limit` images across batches', async () => {
    await seedImages([11, 12, 13]);
    for (const id of [11, 12, 13]) await ruling(id, MOD, 'clearMinor', 10);
    expect(await run({ dryRun: 'false', limit: '2', batchSize: '1' })).toMatchObject({
      images: 2,
    });
    expect(await disabledImages()).toEqual([11, 12]);
  });

  it('stops querying once the limit is met', async () => {
    await seedImages([11, 12, 13]);
    for (const id of [11, 12, 13]) await ruling(id, MOD, 'clearMinor', 10);
    dbMock.dbWrite.$queryRaw.mockClear();
    await run({ dryRun: 'false', limit: '1', batchSize: '1' });
    const selections = dbMock.dbWrite.$queryRaw.mock.calls.filter(([s]) =>
      (s as unknown as string[]).join('').includes('DISTINCT ON')
    );
    expect(selections).toHaveLength(1);
  });
});
