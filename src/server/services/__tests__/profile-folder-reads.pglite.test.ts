import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { CacheTTL } from '~/server/common/constants';
import { NsfwLevel } from '~/server/common/enums';
import {
  allBrowsingLevelsFlag,
  publicBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';

/**
 * The folder reads against real tables: per-type counts and card items held to what a viewer may
 * see, and who may open a folder. Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let pg: PGlite;
vi.mock('~/server/db/kyselyDb', () => ({
  kyselyRead: pgliteKysely(() => pg),
  kyselyWrite: pgliteKysely(() => pg),
}));

const {
  getFolderSummaries,
  getViewerFolderSummaries,
  getProfileFolder,
  getFolderItems,
  getFoldersForItem,
} = await import('~/server/services/profile-folder-reads.service');

const MIGRATION = readFileSync(
  path.resolve(
    __dirname,
    '../../../../packages/civitai-db-schema/prisma/migrations/20271124120000_profile_folders/migration.sql'
  ),
  'utf8'
);

const OWNER = 5;
const STRANGER = 6;
const FOLDER = 10;
const PRIVATE_FOLDER = 11;
const COLLECTION = 12;
const UNLISTED_FOLDER = 13;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TYPE "CollectionMode" AS ENUM ('Contest', 'Bookmark');
    CREATE TABLE "Collection" (
      id int PRIMARY KEY, "userId" int NOT NULL, mode "CollectionMode",
      name text NOT NULL DEFAULT 'f', description text, read text NOT NULL DEFAULT 'Public'
    );
    CREATE TABLE "CollectionItem" (
      id int PRIMARY KEY,
      "collectionId" int NOT NULL,
      "addedById" int,
      "modelId" int,
      "imageId" int,
      "articleId" int,
      "postId" int,
      status text NOT NULL DEFAULT 'ACCEPTED'
    );
    CREATE TABLE "UserProfile" ("userId" int PRIMARY KEY);
    CREATE TABLE "Model" (
      id int PRIMARY KEY, "nsfwLevel" int NOT NULL DEFAULT 1,
      status text NOT NULL DEFAULT 'Published', mode text, "deletedAt" timestamp,
      availability text NOT NULL DEFAULT 'Public'
    );
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "nsfwLevel" int NOT NULL DEFAULT 1,
      "publishedAt" timestamp DEFAULT now() - interval '1 day',
      availability text NOT NULL DEFAULT 'Public'
    );
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "postId" int, "userId" int NOT NULL DEFAULT 5,
      "nsfwLevel" int NOT NULL DEFAULT 1, "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
      "needsReview" text, ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
      "acceptableMinor" boolean NOT NULL DEFAULT false, minor boolean NOT NULL DEFAULT false,
      "blockedFor" text, "modelRestricted" boolean NOT NULL DEFAULT false,
      "tosViolation" boolean NOT NULL DEFAULT false,
      metadata jsonb, "scanJobs" jsonb
    );
    CREATE TABLE "Article" (
      id int PRIMARY KEY, "nsfwLevel" int NOT NULL DEFAULT 1,
      status text NOT NULL DEFAULT 'Published', "publishedAt" timestamp DEFAULT now(),
      availability text NOT NULL DEFAULT 'Public', ingestion text NOT NULL DEFAULT 'Scanned'
    );
  `);
  const [part1, part2] = MIGRATION.split(/^-- Part 2.*$/m);
  await pg.exec(part1);
  await pg.exec(part2);
});

afterAll(async () => {
  await pg?.close();
});

const entityTable = {
  modelId: 'Model',
  imageId: 'Image',
  articleId: 'Article',
  postId: 'Post',
} as const;

/**
 * A folder item and the visible, PG-rated model, image (on a published post), article or published
 * post it holds. An image's post shares its id, so post items take ids no image item uses.
 */
const item = async (
  id: number,
  column: 'modelId' | 'imageId' | 'articleId' | 'postId',
  extra = ''
) => {
  if (column === 'imageId') {
    await pg.query(`INSERT INTO "Post" (id) VALUES ($1) ON CONFLICT DO NOTHING`, [id]);
    await pg.query(`INSERT INTO "Image" (id, "postId") VALUES ($1, $1) ON CONFLICT DO NOTHING`, [
      id,
    ]);
  } else
    await pg.query(`INSERT INTO "${entityTable[column]}" (id) VALUES ($1) ON CONFLICT DO NOTHING`, [
      id,
    ]);
  await pg.query(
    `INSERT INTO "CollectionItem" (id, "collectionId", "${column}"${extra ? ', status' : ''})
     VALUES ($1, $2, $1${extra ? ', $3' : ''})`,
    extra ? [id, FOLDER, extra] : [id, FOLDER]
  );
};

const summaryAt = async (browsingLevel = allBrowsingLevelsFlag) =>
  (await getFolderSummaries([FOLDER], browsingLevel)).get(FOLDER);

beforeEach(async () => {
  installFakeCacheRedis();
  await pg.exec(`
    DELETE FROM "CollectionItem"; DELETE FROM "Collection";
    DELETE FROM "Model"; DELETE FROM "Image"; DELETE FROM "Post"; DELETE FROM "Article";
  `);
  await pg.query(
    `INSERT INTO "Collection" (id, "userId", mode, read) VALUES
       ($1, $4, 'Folder', 'Public'), ($2, $4, 'Folder', 'Private'), ($3, $4, NULL, 'Public'),
       ($5, $4, 'Folder', 'Unlisted')`,
    [FOLDER, PRIVATE_FOLDER, COLLECTION, OWNER, UNLISTED_FOLDER]
  );
});

describe('getFolderSummaries', () => {
  it('counts accepted items by type', async () => {
    await item(1, 'modelId');
    await item(2, 'imageId');
    await item(3, 'imageId');
    await item(4, 'articleId');
    await item(5, 'imageId', 'REJECTED');
    const summary = (await getFolderSummaries([FOLDER, PRIVATE_FOLDER], allBrowsingLevelsFlag)).get(
      FOLDER
    );
    expect(summary?.counts).toEqual({ Model: 1, Image: 2, Article: 1, Post: 0, total: 4 });
    expect(
      (await getFolderSummaries([PRIVATE_FOLDER], allBrowsingLevelsFlag)).get(PRIVATE_FOLDER)
        ?.counts.total
    ).toBe(0);
  });

  it('counts and shows only what the feeds would list', async () => {
    for (let id = 1; id <= 10; id++) await item(id, id <= 7 ? 'imageId' : 'modelId');
    for (let id = 11; id <= 15; id++) await item(id, 'articleId');
    for (let id = 16; id <= 23; id++) await item(id, id <= 18 || id === 23 ? 'imageId' : 'modelId');
    await pg.exec(`
      UPDATE "Post" SET "publishedAt" = NULL WHERE id = 1;
      UPDATE "Post" SET "publishedAt" = now() + interval '1 day' WHERE id = 2;
      UPDATE "Post" SET availability = 'Private' WHERE id = 3;
      UPDATE "Image" SET "needsReview" = 'minor' WHERE id = 4;
      UPDATE "Image" SET ingestion = 'Pending' WHERE id = 5;
      UPDATE "Model" SET status = 'Draft' WHERE id = 8;
      UPDATE "Model" SET mode = 'TakenDown' WHERE id = 9;
      UPDATE "Article" SET status = 'Draft' WHERE id = 12;
      UPDATE "Article" SET ingestion = 'Pending' WHERE id = 13;
      UPDATE "Article" SET availability = 'Private' WHERE id = 14;
      UPDATE "Article" SET "publishedAt" = NULL WHERE id = 15;
      UPDATE "Image" SET "acceptableMinor" = TRUE WHERE id = 16;
      UPDATE "Image" SET "blockedFor" = 'tos' WHERE id = 17;
      UPDATE "Image" SET ingestion = 'Pending', "nsfwLevelLocked" = TRUE WHERE id = 6;
      UPDATE "Image" SET "nsfwLevel" = 0 WHERE id = 18;
      UPDATE "Model" SET availability = 'Private' WHERE id = 19;
      UPDATE "Model" SET "deletedAt" = now() WHERE id = 20;
      UPDATE "Image" SET "tosViolation" = TRUE WHERE id = 23;
    `);
    const summary = await summaryAt();
    expect(summary?.counts).toEqual({ Model: 3, Image: 2, Article: 1, Post: 0, total: 6 });
    expect(summary?.preview.map((ref) => ref.id)).toEqual([22, 21, 11, 10, 7, 6]);
  });

  it("holds counts and card items to the viewer's browsing level", async () => {
    await item(1, 'imageId');
    await item(2, 'imageId');
    await item(3, 'modelId');
    await pg.exec(`
      UPDATE "Image" SET "nsfwLevel" = ${NsfwLevel.X} WHERE id = 2;
      UPDATE "Model" SET "nsfwLevel" = ${NsfwLevel.R} WHERE id = 3;
    `);
    expect((await summaryAt())?.counts).toEqual({
      Model: 1,
      Image: 2,
      Article: 0,
      Post: 0,
      total: 3,
    });
    const atPg = await summaryAt(publicBrowsingLevelsFlag);
    expect(atPg?.counts).toEqual({ Model: 0, Image: 1, Article: 0, Post: 0, total: 1 });
    expect(atPg?.preview).toEqual([{ type: 'Image', id: 1 }]);
    expect((await summaryAt(NsfwLevel.X))?.counts).toEqual({
      Model: 0,
      Image: 1,
      Article: 0,
      Post: 0,
      total: 1,
    });
  });

  it('fills the card from what the viewer may see when the newest or showcased items are above it', async () => {
    for (let id = 1; id <= 10; id++) await item(id, 'imageId');
    await pg.exec(`UPDATE "Image" SET "nsfwLevel" = ${NsfwLevel.X} WHERE id > 2`);
    const ids = async () => (await summaryAt(publicBrowsingLevelsFlag))?.preview.map((r) => r.id);
    expect(await ids()).toEqual([2, 1]);

    await pg.exec(`UPDATE "CollectionItem" SET "showcasedAt" = now() WHERE id = 9`);
    expect(await ids()).toEqual([2, 1]);
    expect((await summaryAt())?.preview.map((r) => r.id)).toEqual([9]);
  });

  it('shows the newest items on the card until something is showcased, then only those', async () => {
    for (let id = 1; id <= 10; id++) await item(id, 'imageId');
    const newest = (await summaryAt())?.preview.map((ref) => ref.id);
    expect(newest).toEqual([10, 9, 8, 7, 6, 5, 4, 3]);

    await pg.exec(`
      UPDATE "CollectionItem" SET "showcasedAt" = now() - interval '1 hour' WHERE id = 2;
      UPDATE "CollectionItem" SET "showcasedAt" = now() WHERE id = 7;
    `);
    const showcased = (await summaryAt())?.preview;
    expect(showcased).toEqual([
      { type: 'Image', id: 2 },
      { type: 'Image', id: 7 },
    ]);
  });

  it('counts and shows published posts at their own rating', async () => {
    await item(1, 'imageId');
    for (let id = 101; id <= 106; id++) await item(id, 'postId');
    await pg.exec(`
      UPDATE "Post" SET "publishedAt" = NULL WHERE id = 102;
      UPDATE "Post" SET "publishedAt" = now() + interval '1 day' WHERE id = 103;
      UPDATE "Post" SET availability = 'Private' WHERE id = 104;
      UPDATE "Post" SET "nsfwLevel" = ${NsfwLevel.X} WHERE id = 105;
      UPDATE "Post" SET "nsfwLevel" = 0 WHERE id = 106;
    `);
    const all = await summaryAt();
    expect(all?.counts).toEqual({ Model: 0, Image: 1, Article: 0, Post: 2, total: 3 });
    expect(all?.preview).toEqual([
      { type: 'Post', id: 105 },
      { type: 'Post', id: 101 },
      { type: 'Image', id: 1 },
    ]);
    const atPg = await summaryAt(publicBrowsingLevelsFlag);
    expect(atPg?.counts).toEqual({ Model: 0, Image: 1, Article: 0, Post: 1, total: 2 });
    expect(atPg?.preview).toEqual([
      { type: 'Post', id: 101 },
      { type: 'Image', id: 1 },
    ]);
  });
});

describe('getProfileFolder', () => {
  it('opens a public folder for a visitor, with its counts', async () => {
    await item(1, 'modelId');
    await item(2, 'imageId');
    await pg.exec(`UPDATE "Image" SET "nsfwLevel" = ${NsfwLevel.R} WHERE id = 2`);
    const folder = await getProfileFolder({
      folderId: FOLDER,
      userId: OWNER,
      viewerId: STRANGER,
      browsingLevel: publicBrowsingLevelsFlag,
    });
    expect(folder).toMatchObject({ id: FOLDER, isOwner: false, counts: { Model: 1, total: 1 } });
  });

  it('opens an unlisted folder for a visitor who has its link', async () => {
    await expect(
      getProfileFolder({
        folderId: UNLISTED_FOLDER,
        userId: OWNER,
        viewerId: STRANGER,
        browsingLevel: allBrowsingLevelsFlag,
      })
    ).resolves.toMatchObject({ id: UNLISTED_FOLDER, isOwner: false });
  });

  it('hides a private folder from a visitor but not from its owner or a moderator', async () => {
    const open = (viewerId?: number, isModerator?: boolean) =>
      getProfileFolder({
        folderId: PRIVATE_FOLDER,
        userId: OWNER,
        viewerId,
        isModerator,
        browsingLevel: allBrowsingLevelsFlag,
      });
    await expect(open(STRANGER)).rejects.toThrow(/not found/i);
    await expect(open(undefined)).rejects.toThrow(/not found/i);
    await expect(open(OWNER)).resolves.toMatchObject({ id: PRIVATE_FOLDER, isOwner: true });
    await expect(open(STRANGER, true)).resolves.toMatchObject({ id: PRIVATE_FOLDER });
  });

  it("does not open a regular collection, or a folder under another user's profile", async () => {
    await expect(
      getProfileFolder({
        folderId: COLLECTION,
        userId: OWNER,
        viewerId: OWNER,
        browsingLevel: allBrowsingLevelsFlag,
      })
    ).rejects.toThrow(/not found/i);
    await expect(
      getProfileFolder({
        folderId: FOLDER,
        userId: STRANGER,
        viewerId: STRANGER,
        browsingLevel: allBrowsingLevelsFlag,
      })
    ).rejects.toThrow(/not found/i);
  });
});

describe('getProfileFolderHandler', () => {
  // The level a client sends is its own claim: a signed-out viewer is held to PG whatever it asks.
  it("holds a signed-out viewer's requested level to the domain cap", async () => {
    const { getProfileFolderHandler } = await import(
      '~/server/controllers/profile-folders.controller'
    );
    await item(1, 'imageId');
    await item(2, 'imageId');
    await pg.exec(`UPDATE "Image" SET "nsfwLevel" = ${NsfwLevel.X} WHERE id = 2`);
    const ctx = {
      user: undefined,
      features: { canViewNsfw: true, isGreen: false },
      req: { headers: { host: 'civitai.red' } },
    } as unknown as Parameters<typeof getProfileFolderHandler>[0]['ctx'];
    const folder = await getProfileFolderHandler({
      input: { userId: OWNER, folderId: FOLDER, browsingLevel: allBrowsingLevelsFlag },
      ctx,
    });
    expect(folder.counts).toEqual({ Model: 0, Image: 1, Article: 0, Post: 0, total: 1 });
  });

  it("holds a signed-out viewer's requested level to the domain cap on the folder list", async () => {
    const { getProfileFoldersHandler } = await import(
      '~/server/controllers/profile-folders.controller'
    );
    await item(1, 'imageId');
    await item(2, 'imageId');
    await pg.exec(`UPDATE "Image" SET "nsfwLevel" = ${NsfwLevel.X} WHERE id = 2`);
    dbMock.dbRead.collection.findMany.mockResolvedValue([
      { id: FOLDER, name: 'f', description: null, read: 'Public' },
    ] as never);
    dbMock.dbRead.userProfile.findUnique.mockResolvedValue({ folderRows: null } as never);
    const ctx = {
      user: undefined,
      features: { canViewNsfw: true, isGreen: false },
      req: { headers: { host: 'civitai.red' } },
    } as unknown as Parameters<typeof getProfileFoldersHandler>[0]['ctx'];
    const { rows } = await getProfileFoldersHandler({
      input: { userId: OWNER, browsingLevel: allBrowsingLevelsFlag },
      ctx,
    });
    const [card] = rows.flatMap((row) => row.folders);
    expect(card.counts).toEqual({ Model: 0, Image: 1, Article: 0, Post: 0, total: 1 });
    expect(card.preview).toEqual([{ type: 'Image', id: 1 }]);
  });
});

describe('getViewerFolderSummaries', () => {
  it('serves visitors a cached summary while the owner reads the folder live', async () => {
    await item(1, 'modelId');
    const visitorCount = async () =>
      (await getViewerFolderSummaries([FOLDER], false, allBrowsingLevelsFlag)).get(FOLDER)?.counts
        .total;
    expect(await visitorCount()).toBe(1);

    await item(2, 'imageId');
    expect(await visitorCount()).toBe(1);
    expect(
      (await getViewerFolderSummaries([FOLDER], true, allBrowsingLevelsFlag)).get(FOLDER)?.counts
    ).toEqual({
      Model: 1,
      Image: 1,
      Article: 0,
      Post: 0,
      total: 2,
    });
    const visitorFolder = await getProfileFolder({
      folderId: FOLDER,
      userId: OWNER,
      viewerId: STRANGER,
      browsingLevel: allBrowsingLevelsFlag,
    });
    expect(visitorFolder.counts.total).toBe(1);
    const ownerFolder = await getProfileFolder({
      folderId: FOLDER,
      userId: OWNER,
      viewerId: OWNER,
      browsingLevel: allBrowsingLevelsFlag,
    });
    expect(ownerFolder.counts.total).toBe(2);

    // Nothing busts the cache, so its TTL is what bounds how far a visitor trails the folder.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + (CacheTTL.sm + 1) * 1000);
      expect(await visitorCount()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('getFolderItems', () => {
  it("lists the owner's folder items with their ids and showcase state, and nothing for others", async () => {
    await item(1, 'modelId');
    await item(2, 'articleId');
    await pg.exec(`UPDATE "CollectionItem" SET "showcasedAt" = now() WHERE id = 2`);
    expect(await getFolderItems({ folderId: FOLDER, userId: OWNER })).toEqual([
      { type: 'Article', id: 2, collectionItemId: 2, showcased: true },
      { type: 'Model', id: 1, collectionItemId: 1, showcased: false },
    ]);
    expect(await getFolderItems({ folderId: FOLDER, userId: STRANGER })).toEqual([]);
  });

  it('puts the showcased items first in card order, then the rest newest first', async () => {
    for (const id of [1, 2, 3, 4]) await item(id, 'modelId');
    await pg.exec(`
      UPDATE "CollectionItem" SET "showcasedAt" = now() - interval '1 minute' WHERE id = 1;
      UPDATE "CollectionItem" SET "showcasedAt" = now() - interval '2 minutes' WHERE id = 3;
    `);
    const items = await getFolderItems({ folderId: FOLDER, userId: OWNER });
    expect(items.map((entry) => entry.collectionItemId)).toEqual([3, 1, 4, 2]);
  });

  it('lists a post as a Post item, whether or not it is published', async () => {
    await item(101, 'postId');
    await pg.exec(`UPDATE "Post" SET "publishedAt" = NULL WHERE id = 101`);
    expect(await getFolderItems({ folderId: FOLDER, userId: OWNER })).toEqual([
      { type: 'Post', id: 101, collectionItemId: 101, showcased: false },
    ]);
  });
});

describe('getFoldersForItem', () => {
  it("lists only the caller's folders, marking those that hold the item", async () => {
    await item(7, 'imageId');
    await pg.query(
      `INSERT INTO "CollectionItem" (id, "collectionId", "imageId") VALUES (8, $1, 7), (9, $2, 7)`,
      [PRIVATE_FOLDER, COLLECTION]
    );
    await pg.query(
      `INSERT INTO "CollectionItem" (id, "collectionId", "imageId", status) VALUES (10, $1, 7, 'REJECTED')`,
      [UNLISTED_FOLDER]
    );
    const folders = await getFoldersForItem({ userId: OWNER, type: 'Image', id: 7 });
    expect(folders.map(({ id, contains }) => ({ id, contains }))).toEqual([
      { id: UNLISTED_FOLDER, contains: false },
      { id: PRIVATE_FOLDER, contains: true },
      { id: FOLDER, contains: true },
    ]);
    expect(await getFoldersForItem({ userId: OWNER, type: 'Model', id: 7 })).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: FOLDER, contains: false })])
    );
    expect(await getFoldersForItem({ userId: STRANGER, type: 'Image', id: 7 })).toEqual([]);
  });

  it('marks the folders that hold a post by its post id', async () => {
    await item(101, 'postId');
    await item(7, 'imageId');
    const folders = await getFoldersForItem({ userId: OWNER, type: 'Post', id: 101 });
    expect(folders.find((folder) => folder.id === FOLDER)?.contains).toBe(true);
    // Image 7's post shares its id with the image, not with this folder's post item.
    const imagePost = await getFoldersForItem({ userId: OWNER, type: 'Post', id: 7 });
    expect(imagePost.find((folder) => folder.id === FOLDER)?.contains).toBe(false);
  });
});
