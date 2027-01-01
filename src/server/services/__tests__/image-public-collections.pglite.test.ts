import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import type { Prisma } from '@prisma/client';
import type { NextApiRequest, NextApiResponse } from 'next';
import { postModelTablesSql, serverCopyTablesSql } from '@civitai/db-queries/test/image-uses';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';
import { WITHHELD_RULE_TABLES_SQL } from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import { childSafetyCaseTablesSql } from '~/server/services/__tests__/child-safety-case-tables';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The image page's "In collections" list: which collections may ever show, and that everything
 * deciding what this viewer sees is read live even when the per-image list is cached.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const db = { pg: null as unknown as PGlite };
vi.mock('~/server/db/kyselyDb.lazy', async () => {
  const { fakeKyselyDbLazy, answerLike } = await import('~/test-utils/kysely-raw-fake');
  const { dbMock } = await import('~/__tests__/mocks/db.mock');
  return fakeKyselyDbLazy(
    answerLike(dbMock.dbRead.$queryRaw),
    answerLike(dbMock.dbWrite.$queryRaw)
  );
});

const { getPublicCollectionsByImage } = await import(
  '~/server/services/image-public-collections.service'
);
const { getCreatorImageCollections } = await import(
  '~/server/services/creator-image-collections.service'
);

const IMAGE = 9001;
const OWNER = 10;
const VIEWER = 20;
const BLOCKED = 30;
const PG = 1;
const R = 4;
const X = 8;

beforeAll(async () => {
  db.pg = new PGlite();
  await db.pg.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');
    CREATE TYPE "ServiceOfferingStatus" AS ENUM ('Draft', 'Active', 'Paused', 'Removed');
    CREATE TABLE "User" (
      id int PRIMARY KEY, "bannedAt" timestamp, "deletedAt" timestamp, username text, image text,
      "profilePictureId" int, muted boolean NOT NULL DEFAULT false, settings jsonb DEFAULT '{}'
    );
    CREATE TABLE "ServiceDealFileEntry" (id serial PRIMARY KEY, "fileId" int, "imageId" int);
    CREATE TABLE "ServiceDealFile" (id serial PRIMARY KEY, "imageId" int);
    CREATE TABLE "CsamReport" (id serial PRIMARY KEY, "userId" int, images jsonb NOT NULL DEFAULT '[]',
      details jsonb NOT NULL DEFAULT '{}', "reportSentAt" timestamp, "archivedAt" timestamp);
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL, "postId" int, "nsfwLevel" int DEFAULT 1,
      "needsReview" text, "blockedFor" text, ingestion "ImageIngestionStatus" DEFAULT 'Scanned',
      "nsfwLevelLocked" boolean DEFAULT false, metadata jsonb NOT NULL DEFAULT '{}', "scanJobs" jsonb,
      "acceptableMinor" boolean NOT NULL DEFAULT false, "modelRestricted" boolean NOT NULL DEFAULT false,
      minor boolean NOT NULL DEFAULT false, poi boolean NOT NULL DEFAULT false,
      "tosViolation" boolean NOT NULL DEFAULT false,
      -- The rest of what the image page reads.
      name text, url text, height int, width int, index int, hash text, "hideMeta" boolean DEFAULT false,
      "createdAt" timestamp DEFAULT now(), "mimeType" text, "scannedAt" timestamp, type text, meta jsonb,
      "firstVisibleAt" timestamp
    );
    CREATE TABLE "ImageReaction" ("imageId" int, "userId" int, reaction text);
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "userId" int NOT NULL, "publishedAt" timestamp,
      availability "Availability" DEFAULT 'Public', "collectionId" int, "modelVersionId" int,
      "model3dId" int
    );
    CREATE TABLE "Model3D" (id int PRIMARY KEY, "userId" int, status text, "deletedAt" timestamp);
    CREATE TABLE "Model" (
      id int PRIMARY KEY, mode text, minor boolean, "sfwOnly" boolean, "gallerySettings" jsonb
    );
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL);
    CREATE TABLE "Article" (
      id int PRIMARY KEY, "coverId" int, status text, "publishedAt" timestamp, ingestion text,
      "bannerId" int, availability "Availability" DEFAULT 'Public', "userId" int
    );
    CREATE TABLE "CollectionContributor" (
      "collectionId" int, "userId" int, permissions "CollectionContributorPermission"[]
    );
    CREATE TABLE "Bounty" (id int PRIMARY KEY, "userId" int, availability "Availability" DEFAULT 'Public');
    CREATE TABLE "BountyEntry" (id int PRIMARY KEY, "bountyId" int NOT NULL, "userId" int);
    CREATE TYPE "CrucibleStatus" AS ENUM ('Pending', 'Active', 'Completed', 'Cancelled');
    CREATE TABLE "Crucible" (id int PRIMARY KEY, status "CrucibleStatus", "endAt" timestamp, "nsfwLevel" int);
    CREATE TABLE "CrucibleEntry" (id int PRIMARY KEY, "crucibleId" int, "userId" int, "imageId" int);
    CREATE TABLE "ImageConnection" ("imageId" int, "entityId" int, "entityType" text);
    CREATE TABLE "ServiceOffering" (
      id int PRIMARY KEY, "sellerId" int NOT NULL, "allowReviewWork" boolean NOT NULL DEFAULT true,
      status "ServiceOfferingStatus" NOT NULL DEFAULT 'Active'
    );
    CREATE TABLE "ServiceDeal" (
      id int PRIMARY KEY, "offeringId" int NOT NULL, "sellerId" int NOT NULL, "buyerId" int NOT NULL,
      "maxNsfwLevel" int NOT NULL DEFAULT 1
    );
    CREATE TABLE "ServiceDealReview" (
      id int PRIMARY KEY, "dealId" int NOT NULL, "buyerId" int NOT NULL, "sellerId" int NOT NULL,
      "publishedAt" timestamp, "hiddenAt" timestamp
    );
    CREATE TABLE "ServiceDealReviewImage" ("reviewId" int NOT NULL, "imageId" int NOT NULL UNIQUE, "sourceFileId" int);
    ${serverCopyTablesSql};
    ${postModelTablesSql};
    CREATE TABLE "Report" (id serial PRIMARY KEY, status text NOT NULL DEFAULT 'Pending');
    CREATE TYPE "CollectionReadConfiguration" AS ENUM ('Private', 'Public', 'Unlisted');
    CREATE TYPE "CollectionItemStatus" AS ENUM ('ACCEPTED', 'REVIEW', 'REJECTED');
    CREATE TABLE "Collection" (
      id int PRIMARY KEY, name text NOT NULL, type text, "userId" int NOT NULL,
      read "CollectionReadConfiguration" NOT NULL DEFAULT 'Public',
      availability "Availability" NOT NULL DEFAULT 'Public', mode text,
      "nsfwLevel" int NOT NULL DEFAULT 1, "imageId" int
    );
    CREATE TABLE "CollectionItem" (
      id serial PRIMARY KEY, "collectionId" int NOT NULL, "imageId" int,
      status "CollectionItemStatus" NOT NULL DEFAULT 'ACCEPTED'
    );
    CREATE TABLE "CollectionMetric" ("collectionId" int, timeframe text, "itemCount" int);
    CREATE TABLE "TagsOnImageDetails" ("imageId" int, "tagId" int, disabled boolean NOT NULL DEFAULT false);
    CREATE TYPE "TagEngagementType" AS ENUM ('Hide', 'Follow', 'Allow');
    CREATE TABLE IF NOT EXISTS "Tag" (id int PRIMARY KEY, name text);
    CREATE TABLE "TagEngagement" ("userId" int, "tagId" int, type "TagEngagementType");
    CREATE TYPE "UserEngagementType" AS ENUM ('Follow', 'Hide', 'Block');
    CREATE TABLE "UserEngagement" (
      "userId" int, "targetUserId" int, type "UserEngagementType", "createdAt" timestamp DEFAULT now()
    );
  `);
  await applyCsamReportListing((sql) => db.pg.exec(sql));
  await db.pg.exec(WITHHELD_RULE_TABLES_SQL);
  await db.pg.exec(childSafetyCaseTablesSql);
  const raw = pgliteRaw(db.pg);
  const answer = async (first: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) =>
    Array.isArray(first)
      ? raw.queryRaw(first as TemplateStringsArray, ...values)
      : (await db.pg.query((first as Prisma.Sql).text, (first as Prisma.Sql).values)).rows;
  vi.mocked(dbMock.dbRead.$queryRaw).mockImplementation(answer as never);
  vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation(answer as never);
  // The cover read, as Prisma would answer the service's select from these tables.
  vi.mocked(dbMock.dbRead.image.findMany).mockImplementation((async (args: {
    where: { id: { in: number[] } };
  }) => {
    const { rows } = await db.pg.query<Record<string, unknown> & { id: number }>(
      `SELECT * FROM "Image" WHERE id = ANY($1::int[])`,
      [args.where.id.in]
    );
    const tags = await db.pg.query<{ imageId: number; tagId: number }>(
      `SELECT "imageId", "tagId" FROM "TagsOnImageDetails" WHERE NOT disabled AND "imageId" = ANY($1::int[])`,
      [args.where.id.in]
    );
    return rows.map((row) => ({
      ...row,
      tags: tags.rows
        .filter((t) => t.imageId === row.id)
        .map((t) => ({ tag: { id: t.tagId, name: '', type: 'Label' } })),
    }));
  }) as never);
});
afterAll(() => db.pg?.close());

beforeEach(async () => {
  installFakeCacheRedis();
  await db.pg.exec(`
    TRUNCATE "UserEngagement", "User", "Image", "Post", "Collection", "CollectionItem", "CollectionMetric", "TagsOnImageDetails";
    INSERT INTO "User" (id, username) VALUES (${OWNER}, 'owner'), (${VIEWER}, 'viewer'),
      (${BLOCKED}, 'blocked');
    INSERT INTO "Post" (id, "userId", "publishedAt") VALUES (1, ${OWNER}, now() - interval '1 day');
    INSERT INTO "Image" (id, "userId", "postId", "nsfwLevel", type) VALUES
      (${IMAGE}, ${OWNER}, 1, 1, 'image');
  `);
});

const viewer = (browsingLevel = PG | R | X, id = VIEWER) => ({
  user: { id, username: 'viewer', isModerator: false, showNsfw: true, browsingLevel },
  features: { canViewNsfw: true },
  req: { headers: { host: 'example.test' } },
});
const SIGNED_OUT = {
  user: undefined,
  features: { canViewNsfw: true },
  req: { headers: { host: 'example.test' } },
};

const list = (ctx: object = viewer(), browsingLevel?: number) =>
  getPublicCollectionsByImage({ imageId: IMAGE, browsingLevel, ctx: ctx as never });
const ids = async (ctx?: object, browsingLevel?: number) =>
  (await list(ctx, browsingLevel)).map((row) => row.id);

let nextImageId = 9100;
async function addImage(columns: { userId?: number; nsfwLevel?: number; poi?: boolean } = {}) {
  const id = nextImageId++;
  await db.pg.query(
    `INSERT INTO "Image" (id, "userId", "postId", "nsfwLevel", poi, type, url) VALUES ($1, $2, 1, $3, $4, 'image', $5)`,
    [id, columns.userId ?? OWNER, columns.nsfwLevel ?? PG, columns.poi ?? false, `cover-${id}`]
  );
  return id;
}

async function addCollection(
  id: number,
  {
    items = 1,
    userId = OWNER,
    ...columns
  }: { items?: number; userId?: number } & Record<string, string | number> = {}
) {
  const keys = Object.keys(columns);
  await db.pg.query(
    `INSERT INTO "Collection" (id, name, "userId"${keys.map((k) => `, "${k}"`).join('')})
     VALUES ($1, $2, $3${keys.map((_, i) => `, $${i + 4}`).join('')})`,
    [id, `c${id}`, userId, ...keys.map((k) => columns[k])]
  );
  await db.pg.exec(`
    INSERT INTO "CollectionItem" ("collectionId", "imageId") VALUES (${id}, ${IMAGE});
    INSERT INTO "CollectionMetric" VALUES (${id}, 'AllTime', ${items});
  `);
}

async function block(blocker: number, blocked: number) {
  await db.pg.exec(
    `INSERT INTO "UserEngagement" ("userId", "targetUserId", type) VALUES (${blocker}, ${blocked}, 'Block')`
  );
}

describe('creator membership export', () => {
  const creatorPage = (overrides: Partial<Parameters<typeof getCreatorImageCollections>[0]> = {}) =>
    getCreatorImageCollections({ creatorId: OWNER, browsingLevel: PG, limit: 5, ...overrides });

  it('pages distinct memberships past the sidebar cap, including multiple images in one collection', async () => {
    for (let id = 1; id <= 8; id++) await addCollection(id);
    const secondImage = await addImage();
    const otherCreatorsImage = await addImage({ userId: VIEWER });
    await db.pg.exec(`
      INSERT INTO "CollectionItem" ("collectionId", "imageId") VALUES
        (1, ${IMAGE}), (1, ${secondImage}), (1, ${otherCreatorsImage});
    `);

    const first = await creatorPage();
    expect(first.items.map(({ collection }) => collection.id)).toEqual([1, 2, 3, 4, 5]);
    expect(first.next).toEqual({ imageId: IMAGE, collectionId: 5 });
    const rest = await creatorPage({ cursor: first.next! });
    expect(rest.items.map(({ imageId, collection }) => [imageId, collection.id])).toEqual([
      [IMAGE, 6],
      [IMAGE, 7],
      [IMAGE, 8],
      [secondImage, 1],
    ]);
    expect(rest.next).toBeNull();
  });

  it('finds a membership after 2,000 owned images without memberships', async () => {
    await db.pg.exec(`
      INSERT INTO "Image" (id, "userId", "postId", type)
      SELECT id, ${OWNER}, 1, 'image' FROM generate_series(1, 2000) id;
    `);
    await addCollection(1);
    let page = await creatorPage();
    const nextImageIds = [...Array.from({ length: 19 }, (_, i) => 101 + i * 100), IMAGE];
    for (const imageId of nextImageIds) {
      expect(page).toEqual({ items: [], next: { imageId } });
      page = await creatorPage({ cursor: page.next! });
    }
    expect(page.items).toEqual([
      { imageId: IMAGE, collection: { id: 1, name: 'c1', username: 'owner' } },
    ]);
    expect(page.next).toBeNull();
  });

  it('enforces collection, member and owner visibility on a resumed scan', async () => {
    await addCollection(1);
    await addCollection(2);
    await addCollection(3, { read: 'Unlisted' });
    await addCollection(4, { nsfwLevel: X });
    await addCollection(5);
    await addCollection(6, { userId: VIEWER });
    await addCollection(7, { userId: BLOCKED });
    await addCollection(8);
    await addCollection(9);
    await block(BLOCKED, OWNER);
    await db.pg.exec(`
      UPDATE "CollectionItem" SET status = 'REVIEW' WHERE "collectionId" = 5;
      UPDATE "User" SET settings = '{"hideFromReactionLists": true}' WHERE id = ${VIEWER};
    `);
    const first = await creatorPage({ limit: 1 });
    expect(first.next).toEqual({ imageId: IMAGE, collectionId: 1 });

    await db.pg.exec(`
      UPDATE "Collection" SET read = 'Private' WHERE id = 2;
      DELETE FROM "CollectionItem" WHERE "collectionId" = 8;
    `);
    const rest = await creatorPage({ cursor: first.next! });
    expect(rest.items.map(({ collection }) => collection.id)).toEqual([9]);
  });

  it('requires the dedicated OAuth grant and takes the creator from the authenticated session', async () => {
    const { default: handler } = await import('~/pages/api/v1/creator/image-collections');
    const request = async ({
      signedIn = true,
      tokenScope,
      subject,
      query = {},
    }: {
      signedIn?: boolean;
      tokenScope?: bigint;
      subject?: { type: 'oauth'; id: string } | { type: 'apiKey'; id: number };
      query?: Record<string, string>;
    }) => {
      const headers = new Map<string, unknown>();
      const result = { status: 200, body: undefined as unknown, headers };
      const res = {
        status(code: number) {
          result.status = code;
          return res;
        },
        json(body: unknown) {
          result.body = body;
          return res;
        },
        setHeader: (name: string, value: unknown) => headers.set(name, value),
        getHeader: (name: string) => headers.get(name),
        on: () => res,
        once: () => res,
        end: () => res,
      };
      await handler(
        {
          method: 'GET',
          query,
          headers: {},
          cookies: {},
          url: '/api/v1/creator/image-collections',
          context: {
            session: signedIn ? { user: { id: OWNER, username: 'owner' } } : null,
            tokenScope,
            subject,
          },
        } as unknown as NextApiRequest,
        res as unknown as NextApiResponse
      );
      return result;
    };

    expect((await request({ signedIn: false })).status).toBe(401);

    const oauth = { type: 'oauth', id: 'test-client' } as const;
    const grant = { tokenScope: TokenScope.CreatorCollectionsRead, subject: oauth };
    expect((await request({})).status).toBe(403);
    expect((await request({ tokenScope: TokenScope.CollectionsRead, subject: oauth })).status).toBe(
      403
    );
    expect((await request({ ...grant, subject: { type: 'apiKey', id: 1 } })).status).toBe(403);
    expect((await request({ ...grant, query: { userId: String(VIEWER) } })).status).toBe(400);
    expect((await request({ ...grant, query: { cursor: 'xxx' } })).status).toBe(400);

    await addCollection(1);
    await addCollection(2);
    const response = await request({ ...grant, query: { limit: '1' } });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.body).toMatchObject({
      items: [{ imageId: IMAGE, collection: { id: 1, name: 'c1', username: 'owner' } }],
      nextCursor: expect.any(String),
    });
    const { nextCursor } = response.body as { nextCursor: string };
    const next = await request({ ...grant, query: { limit: '1', cursor: nextCursor } });
    expect(next.body).toEqual({
      items: [{ imageId: IMAGE, collection: { id: 2, name: 'c2', username: 'owner' } }],
      nextCursor: null,
    });
  });
});

describe('which collections may ever be listed', () => {
  it('lists a public collection holding the image, with its owner and size (control)', async () => {
    await addCollection(1, { items: 12 });
    expect(await list()).toEqual([
      expect.objectContaining({
        id: 1,
        name: 'c1',
        itemCount: 12,
        user: { id: OWNER, username: 'owner' },
      }),
    ]);
  });

  it('never lists a private, unlisted, unsearchable, early-access, contest or folder collection', async () => {
    await addCollection(1);
    await addCollection(2, { read: 'Private' });
    await addCollection(3, { read: 'Unlisted' });
    await addCollection(4, { availability: 'Unsearchable' });
    await addCollection(5, { availability: 'EarlyAccess' });
    await addCollection(6, { mode: 'Contest' });
    await addCollection(7, { mode: 'Folder' });
    expect(await ids()).toEqual([1]);
  });

  it("never lists a banned owner's collection, or one where the image is not accepted", async () => {
    await db.pg.exec(`INSERT INTO "User" (id, username, "bannedAt") VALUES (40, 'banned', now())`);
    await addCollection(1);
    await addCollection(2, { userId: 40 });
    await addCollection(3);
    await db.pg.exec(`UPDATE "CollectionItem" SET status = 'REVIEW' WHERE "collectionId" = 3`);
    expect(await ids()).toEqual([1]);
  });

  it('lists the biggest first, at most five', async () => {
    for (const [id, items] of [
      [1, 3],
      [2, 50],
      [3, 7],
      [4, 1],
      [5, 20],
      [6, 9],
    ])
      await addCollection(id, { items });
    expect(await ids()).toEqual([2, 5, 6, 3, 1]);
  });

  it('keeps only the 50 biggest per image as candidates, so a smaller one behind them never lists', async () => {
    await db.pg.exec(`INSERT INTO "User" (id, username) VALUES (41, 'hidden')`);
    for (let id = 1; id <= 50; id++) await addCollection(id, { items: 100 + id, userId: 41 });
    await addCollection(51, { items: 1 });
    await db.pg.exec(
      `INSERT INTO "UserEngagement" ("userId", "targetUserId", type) VALUES (${VIEWER}, 41, 'Hide')`
    );
    expect(await ids()).toEqual([]);
    expect(await ids(SIGNED_OUT)).toHaveLength(5);
  });

  it('returns nothing for an image the viewer may not open', async () => {
    await addCollection(1);
    await db.pg.exec(`UPDATE "Post" SET "publishedAt" = NULL`);
    expect(await list()).toEqual([]);
  });
});

describe('what this viewer sees, read live past the cache', () => {
  it('drops a collection the image left, or that went private, after the list was cached', async () => {
    await addCollection(1);
    await addCollection(2);
    await addCollection(3);
    expect(await ids()).toEqual([3, 2, 1]);
    await db.pg.exec(`
      -- Collection 1 keeps another item, so only the image's own removal can drop it.
      INSERT INTO "CollectionItem" ("collectionId", "imageId") VALUES (1, ${IMAGE + 1});
      DELETE FROM "CollectionItem" WHERE "collectionId" = 1 AND "imageId" = ${IMAGE};
      UPDATE "Collection" SET read = 'Private' WHERE id = 2;
    `);
    expect(await ids()).toEqual([3]);
  });

  it("drops a collection above the viewer's level, even when the request asks for more", async () => {
    await addCollection(1);
    await addCollection(2, { nsfwLevel: X });
    expect(await ids(viewer())).toEqual([2, 1]);
    expect(await ids(viewer(PG))).toEqual([1]);
    expect(await ids(SIGNED_OUT, PG | R | X)).toEqual([1]);
  });

  it('drops a collection whose owner the viewer hid or blocked, or who blocked the viewer, and still fills five', async () => {
    await db.pg.exec(`INSERT INTO "User" (id, username) VALUES (41, 'hidden'), (42, 'blocker')`);
    await addCollection(1, { items: 100, userId: BLOCKED });
    await addCollection(2, { items: 90, userId: 41 });
    await addCollection(3, { items: 80, userId: 42 });
    for (const id of [4, 5, 6, 7, 8, 9]) await addCollection(id, { items: 10 - id });
    await block(VIEWER, BLOCKED);
    await db.pg.exec(
      `INSERT INTO "UserEngagement" ("userId", "targetUserId", type) VALUES (${VIEWER}, 41, 'Hide')`
    );
    await block(42, VIEWER);
    expect(await ids()).toEqual([4, 5, 6, 7, 8]);
  });

  it('drops a collection whose owner opted out of who-collected lists, except for that owner', async () => {
    const optOut = (id: number) =>
      db.pg.exec(`UPDATE "User" SET settings = '{"hideFromReactionLists": true}' WHERE id = ${id}`);
    await db.pg.exec(`INSERT INTO "User" (id, username) VALUES (43, 'private')`);
    await addCollection(1);
    await addCollection(2, { items: 5, userId: 43 });
    expect(await ids(SIGNED_OUT)).toEqual([2, 1]);

    await optOut(43);
    expect(await ids(SIGNED_OUT)).toEqual([1]);
    expect(await ids(viewer())).toEqual([1]);
    expect(await ids(viewer(undefined, 43))).toEqual([2, 1]);
    // A viewer's own opt-out hides them from others; it does not hide others from them.
    await optOut(VIEWER);
    expect(await ids(viewer())).toEqual([1]);
  });
});

describe('collection covers', () => {
  const cover = async (ctx: object = viewer()) => (await list(ctx))[0]?.image?.id ?? null;

  it('serves a cover the viewer may see (control)', async () => {
    const image = await addImage();
    await addCollection(1, { imageId: image });
    expect(await cover()).toBe(image);
  });

  it("drops a cover above the viewer's level", async () => {
    const image = await addImage({ nsfwLevel: X });
    await addCollection(1, { imageId: image });
    expect(await cover(viewer(PG))).toBeNull();
  });

  it("drops a cover re-rated above the viewer's level after the list was cached", async () => {
    const image = await addImage();
    await addCollection(1, { imageId: image });
    expect(await cover(viewer(PG))).toBe(image);
    await db.pg.exec(`UPDATE "Image" SET "nsfwLevel" = ${X} WHERE id = ${image}`);
    expect(await cover(viewer(PG))).toBeNull();
  });

  it('drops a cover by an uploader the viewer blocked', async () => {
    const image = await addImage({ userId: BLOCKED });
    await addCollection(1, { imageId: image });
    await block(VIEWER, BLOCKED);
    expect(await list()).toEqual([expect.objectContaining({ id: 1, image: null })]);
  });

  it('serves a cover without its server-owned metadata', async () => {
    const image = await addImage();
    await db.pg.exec(
      `UPDATE "Image" SET metadata = '{"width": 512, "judgeRating": {"userId": 77}}' WHERE id = ${image}`
    );
    await addCollection(1, { imageId: image });
    const [row] = await list();
    expect(row.image?.metadata).toEqual({ width: 512 });
  });

  it("drops a cover the viewer's browsing settings exclude (a POI image, mature viewer)", async () => {
    const image = await addImage({ nsfwLevel: R, poi: true });
    await addCollection(1, { imageId: image });
    expect(await cover()).toBeNull();
  });
});
