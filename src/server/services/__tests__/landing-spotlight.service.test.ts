import { postModelTablesSql, serverCopyTablesSql } from '@civitai/db-queries/test/image-uses';
import fs from 'fs';
import path from 'path';
import { WITHHELD_RULE_TABLES_SQL } from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import '~/__tests__/mocks/logging.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { constants } from '~/server/common/constants';
import {
  createSpotlightSchema,
  updateSpotlightSchema,
} from '~/server/schema/landing-spotlight.schema';
import {
  createSpotlight,
  deleteSpotlight,
  disableSpotlight,
  enableSpotlight,
  getLandingSpotlight,
  getSpotlightSongs,
  listSpotlights,
  reorderSpotlights,
  updateSpotlight,
} from '~/server/services/landing-spotlight.service';
import { isSessionCaller } from '~/server/utils/moderator-endpoint';

/**
 * The spotlight service against an in-process Postgres built from the real migration: what the
 * hero shows, what an agent's credential may and may not do, and that a write reaches readers.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// The withheld-cover check reads through the app's Kysely client; answer it from the harness.
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => harness.pg);
  return { kyselyRead: db, kyselyWrite: db };
});

const MIGRATION = fs.readFileSync(
  path.resolve(
    __dirname,
    '../../../../packages/civitai-db-schema/prisma/migrations/20280107120000_landing_spotlight/migration.sql'
  ),
  'utf8'
);

const SCHEMA = `
  CREATE TYPE "ModelType" AS ENUM ('Checkpoint', 'LORA');
  CREATE TYPE "ModelStatus" AS ENUM ('Draft', 'Published', 'Unpublished');
  CREATE TYPE "ArticleStatus" AS ENUM ('Draft', 'Published', 'Unpublished');
  CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
  CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Article', 'Model');
  CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
 CREATE TYPE "ArticleIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error', 'Rescan');
  CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
  CREATE TABLE "User" (id int PRIMARY KEY);
  CREATE TABLE "Model" (
    id int PRIMARY KEY, name text NOT NULL, type "ModelType" NOT NULL DEFAULT 'Checkpoint',
    status "ModelStatus" NOT NULL DEFAULT 'Published', "deletedAt" timestamp(3),
    "userId" int NOT NULL, poi bool NOT NULL DEFAULT false, minor bool NOT NULL DEFAULT false,
    "tosViolation" bool NOT NULL DEFAULT false, nsfw bool NOT NULL DEFAULT false,
    unlisted bool NOT NULL DEFAULT false,
    availability "Availability" NOT NULL DEFAULT 'Public'
  );
  CREATE TABLE "ModelVersion" (
    id int PRIMARY KEY, "modelId" int NOT NULL, status "ModelStatus" NOT NULL DEFAULT 'Published',
    index int, availability "Availability" NOT NULL DEFAULT 'Public'
  );
  CREATE TABLE "Article" (
    id int PRIMARY KEY, title text NOT NULL, status "ArticleStatus" NOT NULL DEFAULT 'Published',
    "tosViolation" bool NOT NULL DEFAULT false, unlisted bool NOT NULL DEFAULT false,
    availability "Availability" NOT NULL DEFAULT 'Public', "nsfwLevel" int NOT NULL DEFAULT 1,
    ingestion "ArticleIngestionStatus" NOT NULL DEFAULT 'Scanned', "publishedAt" timestamp(3),
    "userId" int
  );
  CREATE TABLE "Post" (
    id int PRIMARY KEY, "userId" int NOT NULL, "publishedAt" timestamp(3), "modelVersionId" int,
    availability "Availability" NOT NULL DEFAULT 'Public', "collectionId" int
  );
  CREATE TABLE "Image" (
    id int PRIMARY KEY, url text NOT NULL, type "MediaType" NOT NULL DEFAULT 'image', width int,
    height int, hash text, "nsfwLevel" int NOT NULL DEFAULT 1,
    "modelRestricted" bool NOT NULL DEFAULT false, "userId" int NOT NULL, "needsReview" text,
    "postId" int, ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned', "blockedFor" text,
    "tosViolation" bool NOT NULL DEFAULT false, "acceptableMinor" bool NOT NULL DEFAULT false,
    minor bool NOT NULL DEFAULT false, "scannedAt" timestamp(3) DEFAULT now(),
    poi bool NOT NULL DEFAULT false, "nsfwLevelLocked" bool NOT NULL DEFAULT false,
    metadata jsonb NOT NULL DEFAULT '{}', "scanJobs" jsonb
  );
  -- What a song's visibility check (imageVisibilityConditions) reads besides the above.
  CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');
  CREATE TABLE "CollectionContributor" (
    "collectionId" int, "userId" int, permissions "CollectionContributorPermission"[]
  );
  CREATE TABLE "Bounty" (id int PRIMARY KEY, "userId" int, availability "Availability" DEFAULT 'Public');
  CREATE TABLE "BountyEntry" (id int PRIMARY KEY, "bountyId" int NOT NULL, "userId" int);
  CREATE TABLE "Collection" (id int PRIMARY KEY, "userId" int NOT NULL);
  CREATE TABLE "CollectionItem" (
    id serial PRIMARY KEY, "collectionId" int NOT NULL, "imageId" int, "addedById" int,
    status text NOT NULL
  );
  CREATE TABLE "Track" ("imageId" int PRIMARY KEY, "coverImageId" int UNIQUE);
  ${serverCopyTablesSql};
  ${postModelTablesSql};
  ${WITHHELD_RULE_TABLES_SQL}
  ${MIGRATION}
`;

const OFFICIAL = constants.system.officialUserId;
const OTHER_USER = 77;
const MOD = 4;
const PG = 1;
const R = 4;

let harness: Awaited<ReturnType<typeof startPglitePrisma>>;
let db: never;
const sql = (text: string) => harness.pg.exec(text);

beforeAll(async () => {
  harness = await startPglitePrisma(SCHEMA);
  db = harness.prisma as never;
  await sql(`INSERT INTO "User" (id) VALUES (${OFFICIAL}), (${OTHER_USER}), (${MOD})`);
});
afterAll(async () => {
  await harness?.stop();
});

let nextId = 1;
/**
 * A published official model with a published version and the official account's published PG
 * image on it; `overrides` change what the test is about.
 */
async function seedModel(
  overrides: {
    userId?: number;
    status?: string;
    nsfwLevel?: number;
    needsReview?: string;
    postPublished?: boolean;
    availability?: 'Private';
    poi?: boolean;
    coverTosViolation?: boolean;
  } = {}
) {
  const id = nextId++;
  const userId = overrides.userId ?? OFFICIAL;
  await sql(`
    INSERT INTO "Model" (id, name, "userId", status, availability, poi) VALUES (${id}, 'Model ${id}', ${userId}, '${
    overrides.status ?? 'Published'
  }', '${overrides.availability ?? 'Public'}', ${overrides.poi ?? false});
    INSERT INTO "ModelVersion" (id, "modelId", index) VALUES (${id}, ${id}, 0);
    INSERT INTO "Post" (id, "userId", "publishedAt", "modelVersionId")
      VALUES (${id}, ${userId}, ${
    overrides.postPublished === false ? 'NULL' : "now() - interval '1 day'"
  }, ${id});
    INSERT INTO "Image" (id, url, "nsfwLevel", "userId", "needsReview", "postId", "tosViolation")
      VALUES (${id}, 'cover-${id}', ${overrides.nsfwLevel ?? PG}, ${userId}, ${
    overrides.needsReview ? `'${overrides.needsReview}'` : 'NULL'
  }, ${id}, ${overrides.coverTosViolation ?? false});
  `);
  return { entityType: 'Model' as const, entityId: id, modelVersionId: id, coverImageId: id };
}

/** A row inserted directly, bypassing the write checks, as a row whose model changed later is. */
async function seedRow(
  model: { entityId: number; coverImageId: number },
  {
    enabled = true,
    position = 0,
    entityType = 'Model',
  }: { enabled?: boolean; position?: number; entityType?: string } = {}
) {
  const [row] = (
    await harness.pg.query<{ id: number }>(
      `INSERT INTO "LandingSpotlight" (position, title, "entityType", "entityId", "coverImageId", enabled, "updatedAt")
       VALUES (${position}, 'Row ${model.entityId}', '${entityType}', ${model.entityId}, ${model.coverImageId}, ${enabled}, now())
       RETURNING id`
    )
  ).rows;
  return row.id;
}

/**
 * A published song (an audio image on a public post) by a creator other than the official account;
 * `overrides` change what the test is about.
 */
async function seedSong(
  overrides: {
    type?: 'audio' | 'image';
    nsfwLevel?: number;
    postPublished?: boolean;
    postPrivate?: boolean;
  } = {}
) {
  const id = nextId++;
  await sql(`
    INSERT INTO "Post" (id, "userId", "publishedAt", availability) VALUES (${id}, ${OTHER_USER}, ${
    overrides.postPublished === false ? 'NULL' : "now() - interval '1 day'"
  }, '${overrides.postPrivate ? 'Private' : 'Public'}');
    INSERT INTO "Image" (id, url, type, "nsfwLevel", "userId", "postId")
      VALUES (${id}, 'song-${id}', '${overrides.type ?? 'audio'}', ${
    overrides.nsfwLevel ?? PG
  }, ${OTHER_USER}, ${id});
  `);
  return id;
}

/** A Music row inserted directly, bypassing the write checks. */
async function seedSongRow(songId: number, { enabled = true, position = 0 } = {}) {
  const [row] = (
    await harness.pg.query<{ id: number }>(
      `INSERT INTO "LandingSpotlight" (surface, position, title, "entityType", "entityId", enabled, "updatedAt")
       VALUES ('Music', ${position}, 'Song ${songId}', 'Image', ${songId}, ${enabled}, now())
       RETURNING id`
    )
  ).rows;
  return row.id;
}

/** The tRPC context a procedure hands the service unchanged. */
const MUSIC_ON = { features: { music: true }, req: { headers: {} } };
const songsShown = async () => (await getSpotlightSongs(MUSIC_ON, db)).map((item) => item.songId);
/** The editor list as a moderator without the CSAM grant sees it. */
const listed = (surface: 'Models' | 'Music') => listSpotlights({ surface, csamReview: false }, db);

const titlesShown = async (domain?: 'green') =>
  (await getLandingSpotlight({ domain }, db)).map((item) => item.title);

// The cover and song visibility checks read through the app's db clients; answer them from the harness.
function serveCoverReadsFromHarness() {
  const prisma = harness.prisma;
  const raw = pgliteRaw(harness.pg, { intParams: true });
  dbMock.dbRead.$queryRaw.mockImplementation(raw.queryRaw as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
  for (const client of [dbMock.dbRead, dbMock.dbWrite]) {
    client.image.findMany.mockImplementation(((...a: never[]) =>
      (prisma.image.findMany as (...b: never[]) => unknown)(...a)) as never);
    client.image.findUnique.mockImplementation(((...a: never[]) =>
      (prisma.image.findUnique as (...b: never[]) => unknown)(...a)) as never);
  }
}

beforeEach(async () => {
  installFakeCacheRedis();
  serveCoverReadsFromHarness();
  await sql('DELETE FROM "LandingSpotlight"');
});

describe('the hero read', () => {
  it('shows a live row, and drops every row a gate refuses while the live one stays', async () => {
    const live = await seedRow(await seedModel(), { position: 0 });
    await seedRow(await seedModel(), { enabled: false, position: 1 });
    await seedRow(await seedModel({ nsfwLevel: R }), { position: 2 });
    await seedRow(await seedModel({ needsReview: 'csam' }), { position: 3 });
    await seedRow(await seedModel({ userId: OTHER_USER }), { position: 4 });
    await seedRow(await seedModel({ status: 'Unpublished' }), { position: 5 });
    await seedRow(await seedModel({ postPublished: false }), { position: 6 });
    await seedRow(await seedModel({ availability: 'Private' }), { position: 7 });
    await seedRow(await seedModel({ coverTosViolation: true }), { position: 8 });
    await seedRow(await seedModel({ poi: true }), { position: 9 });
    const withUnscannedArticle = await seedRow(await seedModel(), { position: 10 });
    await sql(`
      INSERT INTO "Article" (id, title, ingestion) VALUES (900, 'Edited, not yet scanned', 'Pending');
      UPDATE "LandingSpotlight" SET "articleId" = 900 WHERE id = ${withUnscannedArticle};
    `);

    const items = await getLandingSpotlight({}, db);

    expect(items.map((item) => item.id)).toEqual([live]);
    expect(items[0].cover.url).toMatch(/^cover-/);
  });

  it('shows at most 7 of 8 live rows, in position order', async () => {
    const byPosition: number[] = [];
    for (let position = 7; position >= 0; position--)
      byPosition[position] = await seedRow(await seedModel(), { position });

    const ids = (await getLandingSpotlight({}, db)).map((item) => item.id);

    expect(ids).toEqual(byPosition.slice(0, 7));
    expect(ids).not.toContain(byPosition[7]);
  });

  it('caches an empty hero when the table cannot be read, so the next request does not retry it', async () => {
    await seedRow(await seedModel());
    const broken = {
      landingSpotlight: {
        findMany: async () => {
          throw new Error('relation "LandingSpotlight" does not exist');
        },
      },
    } as never;

    expect(await getLandingSpotlight({ domain: 'green' }, broken)).toEqual([]);
    expect(await getLandingSpotlight({ domain: 'green' }, db)).toEqual([]);
    expect(await getLandingSpotlight({ domain: 'blue' }, db)).toHaveLength(1);
  });
});

describe('the editor list', () => {
  it('numbers the rows the hero shows, in the order it shows them, and no other', async () => {
    const first = await seedRow(await seedModel(), { position: 0 });
    const refused = await seedRow(await seedModel({ nsfwLevel: R }), { position: 1 });
    const off = await seedRow(await seedModel(), { enabled: false, position: 2 });
    const rest: number[] = [];
    for (let position = 3; position <= 9; position++)
      rest.push(await seedRow(await seedModel(), { position }));

    const rows = await listed('Models');
    const heroPosition = Object.fromEntries(rows.map((row) => [row.id, row.heroPosition]));

    expect(heroPosition[first]).toBe(1);
    expect(heroPosition[refused]).toBeNull();
    expect(heroPosition[off]).toBeNull();
    expect(rest.map((id) => heroPosition[id])).toEqual([2, 3, 4, 5, 6, 7, null]);
    // The same rows, in the same order, as the hero itself.
    const numbered = rows
      .filter((row) => row.heroPosition !== null)
      .sort((a, b) => (a.heroPosition ?? 0) - (b.heroPosition ?? 0));
    expect(numbered.map((row) => row.id)).toEqual(
      (await getLandingSpotlight({}, db)).map((item) => item.id)
    );
  });

  it("returns each row's thumbnail: a Models row's cover, a Music row's song cover", async () => {
    const model = await seedModel();
    const modelRow = await seedRow(model);
    const withCover = await seedSong();
    const withoutCover = await seedSong();
    await sql(`
      INSERT INTO "Image" (id, url, "userId") VALUES (950, 'song-cover', ${OTHER_USER});
      INSERT INTO "Track" ("imageId", "coverImageId") VALUES (${withCover}, 950);
    `);
    const coveredRow = await seedSongRow(withCover, { position: 0 });
    const bareRow = await seedSongRow(withoutCover, { position: 1 });

    const [models, music] = await Promise.all([listed('Models'), listed('Music')]);
    const thumb = (rows: typeof models, id: number) => rows.find((r) => r.id === id)?.thumbnail;

    expect(thumb(models, modelRow)).toEqual({
      id: model.coverImageId,
      url: `cover-${model.coverImageId}`,
      type: 'image',
    });
    expect(thumb(music, coveredRow)).toEqual({ id: 950, url: 'song-cover', type: 'image' });
    expect(thumb(music, bareRow)).toBeNull();
  });

  it('withholds a cover on CSAM review from a moderator without the grant, and shows it with the grant', async () => {
    const model = await seedModel();
    const modelRow = await seedRow(model, { position: 0 });
    const held = await seedModel({ needsReview: 'csam' });
    const heldRow = await seedRow(held, { position: 1 });
    const song = await seedSong();
    const heldSong = await seedSong();
    await sql(`
      INSERT INTO "Image" (id, url, "userId") VALUES (960, 'song-cover-ok', ${OTHER_USER});
      INSERT INTO "Image" (id, url, "userId", "needsReview") VALUES (961, 'song-cover-held', ${OTHER_USER}, 'csam');
      INSERT INTO "Track" ("imageId", "coverImageId") VALUES (${song}, 960), (${heldSong}, 961);
    `);
    const songRow = await seedSongRow(song, { position: 0 });
    const heldSongRow = await seedSongRow(heldSong, { position: 1 });
    const thumbs = async (surface: 'Models' | 'Music', csamReview: boolean) =>
      Object.fromEntries(
        (await listSpotlights({ surface, csamReview }, db)).map((row) => [
          row.id,
          row.thumbnail?.id ?? null,
        ])
      );

    expect(await thumbs('Models', false)).toEqual({
      [modelRow]: model.coverImageId,
      [heldRow]: null,
    });
    expect(await thumbs('Music', false)).toEqual({ [songRow]: 960, [heldSongRow]: null });
    expect(await thumbs('Models', true)).toEqual({
      [modelRow]: model.coverImageId,
      [heldRow]: held.coverImageId,
    });
    expect(await thumbs('Music', true)).toEqual({ [songRow]: 960, [heldSongRow]: 961 });
  });
});

describe('writes by any moderator credential', () => {
  it('refuses a model the official account does not own, and adds an official one disabled', async () => {
    const theirs = await seedModel({ userId: OTHER_USER });
    const ours = await seedModel();

    await expect(
      createSpotlight({ surface: 'Models', title: 'Theirs', ...theirs, createdById: MOD }, { db })
    ).rejects.toThrow(/official account/);
    const { id } = await createSpotlight(
      { surface: 'Models', title: 'Ours', ...ours, createdById: MOD },
      { db }
    );

    const row = await harness.prisma.landingSpotlight.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ enabled: false, position: 0, createdById: MOD });
  });

  it('takes a live row out of the hero when its title or cover changes', async () => {
    const model = await seedModel();
    const other = await seedModel();
    // A second PG image of the official account on the same model.
    await sql(`INSERT INTO "Image" (id, url, "nsfwLevel", "userId", "postId")
               VALUES (900, 'second', ${PG}, ${OFFICIAL}, ${model.entityId})`);
    const byTitle = await seedRow(model, { position: 0 });
    const byCover = await seedRow(model, { position: 1 });
    const untouched = await seedRow(other, { position: 2 });

    await updateSpotlight({ id: byTitle, title: 'New title' }, { db });
    await updateSpotlight({ id: byCover, coverImageId: 900 }, { db });

    const rows = await harness.prisma.landingSpotlight.findMany({ orderBy: { position: 'asc' } });
    expect(rows.map((row) => [row.id, row.enabled])).toEqual([
      [byTitle, false],
      [byCover, false],
      [untouched, true],
    ]);
  });

  it('refuses `enabled` and `position` on update, and accepts a content change', () => {
    expect(updateSpotlightSchema.safeParse({ id: 1, enabled: true }).success).toBe(false);
    expect(updateSpotlightSchema.safeParse({ id: 1, position: 0 }).success).toBe(false);
    expect(updateSpotlightSchema.safeParse({ id: 1, title: 'Fine' }).success).toBe(true);
  });

  it('refuses a row whose entity type does not match its surface', async () => {
    const model = { title: 'T', entityType: 'Model', entityId: 1, coverImageId: 1 };
    const song = { title: 'T', entityType: 'Image', entityId: 1 };
    expect(createSpotlightSchema.safeParse({ ...model, surface: 'Models' }).success).toBe(true);
    expect(createSpotlightSchema.safeParse({ ...song, surface: 'Music' }).success).toBe(true);
    expect(createSpotlightSchema.safeParse({ ...model, surface: 'Music' }).success).toBe(false);
    expect(createSpotlightSchema.safeParse({ ...song, surface: 'Models' }).success).toBe(false);
    // The service refuses it too, for a caller that skips the schema.
    const songId = await seedSong();
    await expect(
      createSpotlight(
        {
          surface: 'Models',
          title: 'T',
          entityType: 'Image',
          entityId: songId,
          createdById: MOD,
        } as never,
        { db }
      )
    ).rejects.toThrow(/Models row features a Model/);
  });

  it('skips and explains a row whose entity is gone or of a type the hero cannot show yet', async () => {
    const gone = await seedModel();
    const live = await seedModel();
    const goneRow = await seedRow(gone, { position: 0 });
    const imageRow = await seedRow(await seedModel(), { position: 1, entityType: 'Image' });
    await seedRow(live, { position: 2 });
    // No foreign key: deleting the model leaves its row behind.
    await sql(`DELETE FROM "ModelVersion" WHERE "modelId" = ${gone.entityId};
               DELETE FROM "Model" WHERE id = ${gone.entityId};`);

    expect(await titlesShown()).toEqual([`Row ${live.entityId}`]);
    const reasons = Object.fromEntries(
      (await listed('Models')).map((row) => [row.id, row.skipReason])
    );
    expect(reasons[goneRow]).toBe('model not found');
    expect(reasons[imageRow]).toBe('Image is not supported yet');
  });

  it.each([['green' as const], [undefined]])(
    'reaches readers on %s after a write, though the list was cached',
    async (domain) => {
      const id = await seedRow(await seedModel());
      expect(await titlesShown(domain)).toHaveLength(1);

      await disableSpotlight({ id }, { db });

      // A bust leaves the old entry to a reader that loses the refill race; wait for the refill.
      await vi.waitFor(async () => expect(await titlesShown(domain)).toEqual([]));
    }
  );
});

// What a route hands the service: the request and resolveActor's apiKeyId (moderator-endpoint.ts).
const caller = (headers: Record<string, string>, apiKeyId: number | null, url = '/api/mod/x') =>
  ({ req: { headers, query: {}, url }, apiKeyId } as never);
const SESSION = caller({ cookie: 'session' }, null);
const AGENT = caller({ authorization: 'Bearer key' }, 11);
const reviewed = async (id: number) =>
  (await harness.prisma.landingSpotlight.findUniqueOrThrow({ where: { id } })).updatedAt;

describe('the steps only a signed-in person may take', () => {
  it('refuses to enable a row whose model stopped being eligible after it was added', async () => {
    const model = await seedModel();
    const id = await seedRow(model, { enabled: false });
    await sql(`UPDATE "Model" SET status = 'Unpublished' WHERE id = ${model.entityId}`);

    await expect(
      enableSpotlight({ id, updatedAt: await reviewed(id), caller: SESSION }, { db })
    ).rejects.toThrow(/not a published model/);
    expect(await titlesShown()).toEqual([]);
  });

  it('enables and reorders for a session, and refuses an agent', async () => {
    const first = await seedRow(await seedModel(), { enabled: false, position: 0 });
    const second = await seedRow(await seedModel(), { enabled: false, position: 1 });

    await expect(
      enableSpotlight({ id: first, updatedAt: await reviewed(first), caller: AGENT }, { db })
    ).rejects.toThrow(/signed-in moderator session/);
    await expect(
      reorderSpotlights({ surface: 'Models', orderedIds: [second, first], caller: AGENT }, { db })
    ).rejects.toThrow(/signed-in moderator session/);
    expect(await titlesShown()).toEqual([]);

    await enableSpotlight({ id: first, updatedAt: await reviewed(first), caller: SESSION }, { db });
    await enableSpotlight(
      { id: second, updatedAt: await reviewed(second), caller: SESSION },
      { db }
    );
    await reorderSpotlights(
      { surface: 'Models', orderedIds: [second, first], caller: SESSION },
      { db }
    );

    await vi.waitFor(async () =>
      expect((await getLandingSpotlight({}, db)).map((item) => item.id)).toEqual([second, first])
    );
  });

  it('refuses to enable a row changed since the person reviewed it, and enables the reviewed version', async () => {
    const id = await seedRow(await seedModel(), { enabled: false });
    const seen = await reviewed(id);
    await updateSpotlight({ id, title: 'Changed by an agent' }, { db });

    await expect(enableSpotlight({ id, updatedAt: seen, caller: SESSION }, { db })).rejects.toThrow(
      /changed since/
    );
    expect(await titlesShown()).toEqual([]);

    await enableSpotlight({ id, updatedAt: await reviewed(id), caller: SESSION }, { db });
    await vi.waitFor(async () => expect(await titlesShown()).toEqual(['Changed by an agent']));
  });

  it('lets an agent delete a disabled row but not a live one', async () => {
    const live = await seedRow(await seedModel(), { enabled: true });
    const disabled = await seedRow(await seedModel(), { enabled: false });

    await expect(deleteSpotlight({ id: live, caller: AGENT }, { db })).rejects.toThrow(/live/);
    await deleteSpotlight({ id: disabled, caller: AGENT }, { db });

    const ids = (await harness.prisma.landingSpotlight.findMany()).map((row) => row.id);
    expect(ids).toEqual([live]);
  });

  it.each([
    ['a full-scope API key', caller({ authorization: 'Bearer key' }, 11)],
    ['a scoped API key', caller({ authorization: 'Bearer scoped' }, 12)],
    ['a hub or exchanged token', caller({ authorization: 'Bearer eyJ.jwt' }, null)],
    ['an API key in ?token=', caller({ cookie: 'session' }, null, '/api/mod/x?token=key')],
  ])('counts %s as an agent, while a session cookie is a person', (_, agent) => {
    expect(isSessionCaller(SESSION)).toBe(true);
    expect(isSessionCaller(agent)).toBe(false);
  });
});

describe('the Music surface', () => {
  it("adds any creator's public PG song disabled, and refuses a non-audio image, a hidden song and one above PG", async () => {
    const write = (entityId: number) =>
      createSpotlight(
        { surface: 'Music', title: 'A song', entityType: 'Image', entityId, createdById: MOD },
        { db }
      );

    await expect(write(await seedSong({ type: 'image' }))).rejects.toThrow(/not a song/);
    await expect(write(await seedSong({ postPublished: false }))).rejects.toThrow(
      /not visible to signed-out viewers/
    );
    await expect(write(await seedSong({ postPrivate: true }))).rejects.toThrow(
      /not visible to signed-out viewers/
    );
    await expect(write(await seedSong({ nsfwLevel: R }))).rejects.toThrow(/not rated PG/);
    const songId = await seedSong();
    const { id } = await write(songId);

    const row = await harness.prisma.landingSpotlight.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({
      surface: 'Music',
      entityType: 'Image',
      entityId: songId,
      coverImageId: null,
      enabled: false,
    });
  });

  it('refuses the model-only fields on a Music row, and accepts a title change', async () => {
    const id = await seedSongRow(await seedSong(), { enabled: true });

    for (const change of [
      { coverImageId: 1 },
      { modelVersionId: 1 },
      { articleId: 1 },
      { isLaunch: true },
    ])
      await expect(updateSpotlight({ id, ...change }, { db })).rejects.toThrow(/Models rows only/);
    await updateSpotlight({ id, title: 'Renamed', hook: 'New hook' }, { db });

    const row = await harness.prisma.landingSpotlight.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ title: 'Renamed', hook: 'New hook', enabled: false });
  });

  it('refuses to enable a Music row whose song went private, and enables a public one', async () => {
    const hidden = await seedSong();
    const hiddenRow = await seedSongRow(hidden, { enabled: false });
    const publicRow = await seedSongRow(await seedSong(), { enabled: false, position: 1 });
    await sql(`UPDATE "Post" SET availability = 'Private' WHERE id = ${hidden}`);

    await expect(
      enableSpotlight(
        { id: hiddenRow, updatedAt: await reviewed(hiddenRow), caller: SESSION },
        { db }
      )
    ).rejects.toThrow(/not visible to signed-out viewers/);
    await enableSpotlight(
      { id: publicRow, updatedAt: await reviewed(publicRow), caller: SESSION },
      { db }
    );

    const rows = await harness.prisma.landingSpotlight.findMany({ orderBy: { position: 'asc' } });
    expect(rows.map((row) => [row.id, row.enabled])).toEqual([
      [hiddenRow, false],
      [publicRow, true],
    ]);
  });

  it('reads the live songs in order, skips one that became hidden, and says why in list', async () => {
    const first = await seedSong();
    const hidden = await seedSong();
    const third = await seedSong();
    await seedSongRow(first, { position: 0 });
    const hiddenRow = await seedSongRow(hidden, { position: 1 });
    await seedSongRow(third, { position: 2 });
    await seedSongRow(await seedSong(), { position: 3, enabled: false });
    // A Models row never shows on Music.
    await seedRow(await seedModel(), { position: 4 });

    expect(await songsShown()).toEqual([first, hidden, third]);
    const [item] = await getSpotlightSongs(MUSIC_ON, db);
    expect(item).toEqual({
      id: expect.any(Number),
      title: `Song ${first}`,
      hook: null,
      songId: first,
    });

    await sql(`UPDATE "Post" SET "publishedAt" = NULL WHERE id = ${hidden}`);
    // The cached entry expires, as the TTL would.
    installFakeCacheRedis();

    expect(await songsShown()).toEqual([first, third]);
    const reasons = Object.fromEntries(
      (await listed('Music')).map((row) => [row.id, row.skipReason])
    );
    expect(reasons[hiddenRow]).toBe('song not visible to signed-out viewers');
    expect(await titlesShown()).toHaveLength(1);
  });

  it('reads nothing with the music flag off, and the table with it on', async () => {
    const findMany = vi.fn(async () => []);
    const tracked = { landingSpotlight: { findMany } } as never;

    expect(
      await getSpotlightSongs({ features: { music: false }, req: { headers: {} } }, tracked)
    ).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();

    await getSpotlightSongs(MUSIC_ON, tracked);
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('keeps the Music hero in its own cache entry, and a Music write reaches its readers', async () => {
    const song = await seedSong();
    const songRow = await seedSongRow(song, { position: 0 });
    const model = await seedModel();
    await seedRow(model, { position: 0 });

    // Both surfaces at the same domain: neither reads the other's entry.
    expect(await titlesShown()).toEqual([`Row ${model.entityId}`]);
    expect(await songsShown()).toEqual([song]);

    // A row added past the write path is not seen: the read is cached.
    const later = await seedSong();
    await seedSongRow(later, { position: 1 });
    expect(await songsShown()).toEqual([song]);

    await disableSpotlight({ id: songRow }, { db });

    // A bust leaves the old entry to a reader that loses the refill race; wait for the refill.
    await vi.waitFor(async () => expect(await songsShown()).toEqual([later]));
  });
});
