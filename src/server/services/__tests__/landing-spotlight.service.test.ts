import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import '~/__tests__/mocks/logging.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { constants } from '~/server/common/constants';
import { updateSpotlightSchema } from '~/server/schema/landing-spotlight.schema';
import {
  createSpotlight,
  deleteSpotlight,
  disableSpotlight,
  enableSpotlight,
  getLandingSpotlight,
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
    ingestion "ArticleIngestionStatus" NOT NULL DEFAULT 'Scanned'
  );
  CREATE TABLE "Post" (
    id int PRIMARY KEY, "userId" int NOT NULL, "publishedAt" timestamp(3), "modelVersionId" int
  );
  CREATE TABLE "Image" (
    id int PRIMARY KEY, url text NOT NULL, type "MediaType" NOT NULL DEFAULT 'image', width int,
    height int, hash text, "nsfwLevel" int NOT NULL DEFAULT 1,
    "modelRestricted" bool NOT NULL DEFAULT false, "userId" int NOT NULL, "needsReview" text,
    "postId" int, ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned', "blockedFor" text,
    "tosViolation" bool NOT NULL DEFAULT false, "acceptableMinor" bool NOT NULL DEFAULT false,
    minor bool NOT NULL DEFAULT false, "scannedAt" timestamp(3) DEFAULT now(),
    poi bool NOT NULL DEFAULT false
  );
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

const titlesShown = async (domain?: 'green') =>
  (await getLandingSpotlight({ domain }, db)).map((item) => item.title);

// The cover check reads through the app's db clients; answer them from the harness.
function serveCoverReadsFromHarness() {
  const prisma = harness.prisma;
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
    for (let position = 7; position >= 0; position--)
      await seedRow(await seedModel(), { position });

    const items = await getLandingSpotlight({}, db);

    expect(items).toHaveLength(7);
    expect(items.map((item) => item.title)).toEqual(
      [...items].sort((a, b) => b.model.id - a.model.id).map((item) => item.title)
    );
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

  it('refuses surface Music while Models is accepted', async () => {
    const { createSpotlightSchema } = await import('~/server/schema/landing-spotlight.schema');
    const base = { title: 'T', entityType: 'Model', entityId: 1, coverImageId: 1 };
    expect(createSpotlightSchema.safeParse({ ...base, surface: 'Music' }).success).toBe(false);
    expect(createSpotlightSchema.safeParse({ ...base, surface: 'Models' }).success).toBe(true);
    expect(createSpotlightSchema.safeParse({ ...base, entityType: 'Image' }).success).toBe(false);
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
      (await listSpotlights({ surface: 'Models' }, db)).map((row) => [row.id, row.skipReason])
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
