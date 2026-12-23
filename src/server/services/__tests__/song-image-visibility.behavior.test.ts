import { postModelTablesSql, serverCopyTablesSql } from '@civitai/db-queries/test/image-uses';
import { WITHHELD_RULE_TABLES_SQL } from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import type * as DbHelpers from '~/server/db/db-helpers';
import type * as PromClient from '~/server/prom/client';
import type * as RedisCaches from '~/server/redis/caches';
import type { SessionUser } from '~/types/session';

/**
 * Songs are Image rows with type 'audio'. The generic image reads (the image feeds, which every
 * feed route loads its rows through, image.get, post and model-version image lists) serve them as
 * they serve pictures and videos, except a model-version read with no viewer, which fills the shared
 * cache. Each read is run, or its song clause is run, against Postgres rows.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { queryWithTimeoutMock } = vi.hoisted(() => ({ queryWithTimeoutMock: vi.fn() }));
// assertImageVisibleToViewer reads through Kysely; its statements get the PGlite answers below.
vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { fakeKyselyDbLazy, answerLike } = await import('~/test-utils/kysely-raw-fake');
  const { dbMock } = await import('~/__tests__/mocks/db.mock');
  return fakeKyselyDbLazy(
    answerLike(dbMock.dbRead.$queryRaw),
    answerLike(dbMock.dbWrite.$queryRaw)
  );
});
vi.mock('~/server/db/db-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbHelpers>()),
  queryWithTimeout: queryWithTimeoutMock,
}));
vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof RedisCaches>()),
  tagIdsForImagesCache: { fetch: vi.fn().mockResolvedValue({}) },
}));
vi.mock('~/server/prom/client', async (importOriginal) => ({
  ...(await importOriginal<typeof PromClient>()),
  registerCounter: () => ({ inc: vi.fn() }),
}));

import {
  getAllImages,
  getImagesForModelVersion,
  getImagesForPosts,
  imagesForModelVersionsCache,
} from '../image.service';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { commentSurfaces } from '~/server/services/commentv3/surfaces';
import {
  assertImageVisibleToViewer,
  imageVisibilityConditions,
  getVisibleSongIds,
} from '~/server/services/image-visibility.service';

const OWNER = 10;
const STRANGER = 20;
const MOD = 30;

const PICTURE = 1;
const VIDEO = 2;
const SONG = 3;
const STRANGERS_SONG = 4; // STRANGER's own song
const ALL = [PICTURE, VIDEO, SONG, STRANGERS_SONG];
const NO_SONGS = [PICTURE, VIDEO];

const INT4_OID = 23;
let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');
    ${serverCopyTablesSql};
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL, "postId" int, name text, url text NOT NULL DEFAULT 'u',
      "nsfwLevel" int NOT NULL DEFAULT 1, width int, height int, hash text, type text DEFAULT 'image',
      metadata jsonb NOT NULL DEFAULT '{}', meta jsonb, "hideMeta" boolean DEFAULT false,
      minor boolean DEFAULT false, poi boolean DEFAULT false, index int,
      "needsReview" text, "acceptableMinor" boolean DEFAULT false,
      ingestion "ImageIngestionStatus" DEFAULT 'Scanned', "nsfwLevelLocked" boolean DEFAULT false,
      "scanJobs" jsonb, "modelRestricted" boolean DEFAULT false, "blockedFor" text,
      "tosViolation" boolean DEFAULT false
    );
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "userId" int NOT NULL, "modelVersionId" int, "publishedAt" timestamp,
      availability "Availability" DEFAULT 'Public', "collectionId" int
    );
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL);
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int NOT NULL);
    CREATE TABLE "Article" (
      id int PRIMARY KEY, "coverId" int, "bannerId" int, status text, "publishedAt" timestamp, ingestion text, availability "Availability" DEFAULT 'Public', "userId" int
    );
    CREATE TABLE "CollectionContributor" (
      "collectionId" int, "userId" int, permissions "CollectionContributorPermission"[]
    );
    CREATE TABLE "Bounty" (id int PRIMARY KEY, "userId" int, availability "Availability" DEFAULT 'Public');
    CREATE TABLE "BountyEntry" (id int PRIMARY KEY, "bountyId" int NOT NULL, "userId" int);
    CREATE TABLE "ImageConnection" ("imageId" int, "entityId" int, "entityType" text);
    ${postModelTablesSql};

    INSERT INTO "Model" VALUES (1, ${OWNER});
    INSERT INTO "ModelVersion" VALUES (1, 1);
    INSERT INTO "Post" (id, "userId", "modelVersionId", "publishedAt") VALUES
      (1, ${OWNER}, 1, now() - interval '1 day'),
      (2, ${STRANGER}, 1, now() - interval '1 day');
    INSERT INTO "Image" (id, "userId", "postId", index, type) VALUES
      (${PICTURE}, ${OWNER}, 1, 0, 'image'),
      (${VIDEO}, ${OWNER}, 1, 1, 'video'),
      (${SONG}, ${OWNER}, 1, 2, 'audio'),
      (${STRANGERS_SONG}, ${STRANGER}, 2, 0, 'audio');
  `);
  await db.exec(WITHHELD_RULE_TABLES_SQL);
  (dbMock.dbRead.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockImplementation(
    async (first: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
      const sql = Array.isArray(first)
        ? Prisma.sql(first as TemplateStringsArray, ...values)
        : (first as Prisma.Sql);
      const paramTypes = sql.values.map((v) => (Number.isInteger(v) ? INT4_OID : 0));
      return (await db.query(sql.text, sql.values, { paramTypes })).rows;
    }
  );
});

afterAll(async () => {
  await db.close();
});

type Viewer = { id: number; isModerator?: boolean } | undefined;
const asUser = (viewer: Viewer) =>
  (viewer ? { isModerator: false, ...viewer } : undefined) as SessionUser | undefined;
const ids = (rows: { id: number }[]) => rows.map((r) => r.id).sort((a, b) => a - b);

/** The feed statement getAllImages sends, for a viewer. */
async function feedStatement(viewer: Viewer, input: Record<string, unknown> = {}) {
  queryWithTimeoutMock.mockClear();
  await getAllImages({
    limit: 20,
    period: 'AllTime',
    periodMode: 'published',
    sort: 'Newest',
    browsingLevel: 31,
    include: [],
    user: asUser(viewer),
    asModerator: true,
    asOwner: true,
    ...input,
  } as unknown as Parameters<typeof getAllImages>[0]).catch(() => undefined);
  expect(queryWithTimeoutMock, 'the build no longer reaches queryWithTimeout').toHaveBeenCalled();
  return (queryWithTimeoutMock.mock.calls[0][2] as { text: string }).text;
}

beforeEach(() => {
  queryWithTimeoutMock.mockRejectedValue(new Error('stop here'));
});

describe('the image feed (getInfinite, getImagesAsPostsInfinite, v1 images, collections, profiles)', () => {
  it('names no audio type for a signed-out viewer, a stranger or a moderator', async () => {
    for (const [viewer, input] of [
      [undefined, {}],
      [undefined, { types: ['audio'] }],
      [{ id: STRANGER }, { modelId: 1 }],
      [{ id: MOD, isModerator: true }, {}],
    ] as const)
      expect(await feedStatement(viewer, input)).not.toMatch(/'audio'/);
  });
});

describe('image.get', () => {
  const visibleTo = async (viewer: Viewer) => {
    const raw = pgliteRaw(db);
    const visible: number[] = [];
    for (const id of ALL) {
      const where = Prisma.join(
        [
          Prisma.sql`i.id = ${id}`,
          ...imageVisibilityConditions({
            userId: viewer?.id,
            isModerator: viewer?.isModerator,
          }),
        ],
        ' AND '
      );
      const rows =
        await raw.queryRaw`SELECT i.id FROM "Image" i LEFT JOIN "Post" p ON p.id = i."postId" WHERE ${where}`;
      if (rows.length) visible.push(id);
    }
    return visible;
  };

  it('opens every song to a signed-out viewer, a stranger and a moderator', async () => {
    expect(await visibleTo(undefined)).toEqual(ALL);
    expect(await visibleTo({ id: STRANGER })).toEqual(ALL);
    expect(await visibleTo({ id: MOD, isModerator: true })).toEqual(ALL);
  });
});

describe('post images (getImagesForPosts)', () => {
  const read = async (viewer: Viewer) =>
    ids(await getImagesForPosts({ postIds: [1, 2], user: asUser(viewer), browsingLevel: 31 }));

  it('serves every song to a signed-out viewer and a stranger', async () => {
    expect(await read(undefined)).toEqual(ALL);
    expect(await read({ id: STRANGER })).toEqual(ALL);
  });
});

describe('model version images (getImagesForModelVersion)', () => {
  const read = async (viewer?: Viewer) =>
    ids(
      await getImagesForModelVersion({
        modelVersionIds: [1],
        imagesPerVersion: 20,
        user: asUser(viewer),
        browsingLevel: 31,
      })
    );

  // A read with no viewer fills the shared cache every viewer reads, so it holds no song.
  it('serves no song when read with no viewer, as the shared cache is filled', async () => {
    expect(await read()).toEqual(NO_SONGS);
  });

  it('fills the shared cache with no song, read directly', async () => {
    installFakeCacheRedis();
    const write = dbMock.dbWrite.$queryRaw.getMockImplementation();
    // A miss may read the primary right after a write; both answer from the rows above here.
    (dbMock.dbWrite.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      dbMock.dbRead.$queryRaw.getMockImplementation()!
    );
    const cached = await imagesForModelVersionsCache
      .fetch([1])
      .finally(() => dbMock.dbWrite.$queryRaw.mockImplementation(write as never));
    expect(ids(cached[1].images)).toEqual(NO_SONGS);
  });

  // The showcase holds the model owner's posts only, so STRANGERS_SONG is never in it.
  it('serves a signed-in viewer the song', async () => {
    expect(await read({ id: OWNER })).toEqual([...NO_SONGS, SONG]);
    expect(await read({ id: STRANGER })).toEqual([...NO_SONGS, SONG]);
  });
});

describe('reads that open an image by id (assertImageVisibleToViewer)', () => {
  const opens = (viewer: Viewer) =>
    Promise.all(
      ALL.map((id) =>
        assertImageVisibleToViewer({
          id,
          userId: viewer?.id,
          isModerator: viewer?.isModerator,
        }).then(
          () => id,
          () => undefined
        )
      )
    ).then((found) => found.filter((id) => id !== undefined));

  it('opens every song to a signed-out viewer, a stranger and a moderator', async () => {
    expect(await opens(undefined)).toEqual(ALL);
    expect(await opens({ id: STRANGER })).toEqual(ALL);
    expect(await opens({ id: MOD, isModerator: true })).toEqual(ALL);
  });

  it('calls a public song visible signed out, as a picture is', async () => {
    const song = await assertImageVisibleToViewer({
      id: SONG,
      userId: OWNER,
      withSignedOutVerdict: true,
    });
    const picture = await assertImageVisibleToViewer({
      id: PICTURE,
      userId: OWNER,
      withSignedOutVerdict: true,
    });
    expect([song.visibleSignedOut, picture.visibleSignedOut]).toEqual([true, true]);
  });
});

describe("an image's comment section (commentSurfaces.image)", () => {
  const opens = (viewer: Viewer) =>
    Promise.all(
      ALL.map((id) =>
        commentSurfaces.image.assertVisible!(id, {
          user: viewer,
          features: {},
        } as never).then(
          () => id,
          () => undefined
        )
      )
    ).then((found) => found.filter((id) => id !== undefined));

  it("opens every song's thread to a signed-out viewer, a stranger and a moderator", async () => {
    expect(await opens(undefined)).toEqual(ALL);
    expect(await opens({ id: STRANGER })).toEqual(ALL);
    expect(await opens({ id: MOD, isModerator: true })).toEqual(ALL);
  });
});

describe('the by-id song reader (getVisibleSongIds)', () => {
  const DRAFT_SONG = 5;
  const visibleTo = (ownerView: boolean) =>
    getVisibleSongIds({
      ids: [DRAFT_SONG],
      viewer: { user: asUser({ id: OWNER }), ownerView },
    });

  beforeAll(async () => {
    await db.exec(`
      CREATE TYPE "UserEngagementType" AS ENUM ('Follow', 'Hide', 'Block');
      ALTER TABLE "User" ADD COLUMN IF NOT EXISTS username text;
      CREATE TABLE "UserEngagement" (
        "userId" int, "targetUserId" int, type "UserEngagementType", "createdAt" timestamp
      );
      INSERT INTO "Post" (id, "userId") VALUES (5, ${OWNER});
      INSERT INTO "Image" (id, "userId", "postId", index, type) VALUES (${DRAFT_SONG}, ${OWNER}, 5, 0, 'audio');
    `);
    dbMock.dbWrite.$queryRaw.mockImplementation(dbMock.dbRead.$queryRaw.getMockImplementation()!);
  });
  afterAll(async () => {
    await db.exec(`DELETE FROM "Image" WHERE id = ${DRAFT_SONG}; DELETE FROM "Post" WHERE id = 5;`);
  });

  it("opens the owner's unpublished song on the owner's view", async () => {
    expect(await visibleTo(true)).toEqual(new Set([DRAFT_SONG]));
  });

  it('reads a scoped key or app token, which has no owner view, as no one', async () => {
    expect(await visibleTo(false)).toEqual(new Set());
  });
});
