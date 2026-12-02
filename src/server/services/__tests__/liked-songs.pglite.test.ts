import { Prisma } from '@prisma/client';
import { postModelTablesSql, serverCopyTablesSql } from '@civitai/db-queries/test/image-uses';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { SONGS_UNAVAILABLE_MESSAGE } from '~/shared/form-graph/generation/audio/song-metadata';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { userRouter } = await import('~/server/routers/user.router');

const CREATOR = 10;
const LISTENER = 20;
const BLOCKED_LISTENER = 30;
const SONG = 101;
const PICTURE = 102;
const SCHEDULED_SONG = 103;

const SCHEMA = `
  CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
  CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
  CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');
  CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
  CREATE TYPE "UserEngagementType" AS ENUM ('Follow', 'Hide', 'Block');
  CREATE TABLE "User" (id int PRIMARY KEY, username text);
  CREATE TABLE "UserEngagement" ("userId" int, "targetUserId" int, type "UserEngagementType");
  CREATE TABLE "Image" (
    id int PRIMARY KEY, "userId" int NOT NULL, "postId" int, "nsfwLevel" int DEFAULT 1,
    type "MediaType" NOT NULL DEFAULT 'image', minor boolean DEFAULT false,
    "needsReview" text, "blockedFor" text, ingestion "ImageIngestionStatus" DEFAULT 'Scanned',
    "nsfwLevelLocked" boolean DEFAULT false, metadata jsonb NOT NULL DEFAULT '{}', "scanJobs" jsonb,
    "acceptableMinor" boolean NOT NULL DEFAULT false, "modelRestricted" boolean NOT NULL DEFAULT false
  );
  CREATE TABLE "Post" (
    id int PRIMARY KEY, "userId" int NOT NULL, "publishedAt" timestamp,
    availability "Availability" DEFAULT 'Public', "collectionId" int
  );
  CREATE TABLE "Article" (
    id int PRIMARY KEY, "coverId" int, status text, "publishedAt" timestamp, ingestion text,
    "bannerId" int, availability "Availability" DEFAULT 'Public', "userId" int
  );
  CREATE TABLE "CollectionContributor" (
    "collectionId" int, "userId" int, permissions "CollectionContributorPermission"[]
  );
  CREATE TABLE "Bounty" (id int PRIMARY KEY, "userId" int, availability "Availability" DEFAULT 'Public');
  CREATE TABLE "BountyEntry" (id int PRIMARY KEY, "bountyId" int NOT NULL, "userId" int);
  CREATE TABLE "ImageConnection" ("imageId" int, "entityId" int, "entityType" text);
  CREATE TYPE "CollectionType" AS ENUM ('Model', 'Article', 'Post', 'Image', 'Model3D', 'Music');
  CREATE TYPE "CollectionMode" AS ENUM ('Contest', 'Bookmark');
  CREATE TYPE "CollectionWriteConfiguration" AS ENUM ('Private', 'Public', 'Review');
  CREATE TYPE "CollectionReadConfiguration" AS ENUM ('Private', 'Public', 'Unlisted');
  CREATE TYPE "CollectionItemStatus" AS ENUM ('ACCEPTED', 'REVIEW', 'REJECTED');
  CREATE TABLE "Collection" (
    id serial PRIMARY KEY, "userId" int NOT NULL, name text NOT NULL, description text,
    type "CollectionType", mode "CollectionMode", "createdAt" timestamp(3) DEFAULT now(),
    "updatedAt" timestamp(3), nsfw boolean DEFAULT false, "imageId" int,
    write "CollectionWriteConfiguration" NOT NULL DEFAULT 'Private',
    read "CollectionReadConfiguration" NOT NULL DEFAULT 'Private',
    metadata jsonb NOT NULL DEFAULT '{}', availability "Availability" NOT NULL DEFAULT 'Public',
    "nsfwLevel" int NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX "User_bookmark_collection" ON "Collection" ("userId", type, mode)
    WHERE mode = 'Bookmark';
  CREATE TABLE "CollectionItem" (
    id serial PRIMARY KEY, "collectionId" int NOT NULL, "imageId" int, "addedById" int,
    "createdAt" timestamp(3) DEFAULT now(), "updatedAt" timestamp(3),
    status "CollectionItemStatus" NOT NULL DEFAULT 'ACCEPTED'
  );
  CREATE UNIQUE INDEX "CollectionItem_image" ON "CollectionItem" ("collectionId", "imageId")
    WHERE "imageId" IS NOT NULL;
  ${serverCopyTablesSql};
  ${postModelTablesSql};
  ALTER TABLE "Image" ADD COLUMN url text;
`;

let harness: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  harness = await startPglitePrisma(SCHEMA);
  const { prisma } = harness;
  const route = (client: 'dbRead' | 'dbWrite', table: string, method: string, select?: object) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const delegate = (prisma as any)[table];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (dbMock[client] as any)[table][method].mockImplementation((args: object) =>
      delegate[method](select ? { ...args, select } : args)
    );
  };
  const collection = { id: true, userId: true, name: true, type: true, mode: true };
  route('dbRead', 'image', 'findUnique');
  route('dbRead', 'collection', 'findFirst', collection);
  route('dbRead', 'collection', 'findMany', collection);
  route('dbWrite', 'collection', 'findFirst', collection);
  route('dbWrite', 'collection', 'create', collection);
  route('dbRead', 'collectionItem', 'findMany');
  route('dbWrite', 'collectionItem', 'findFirst', { id: true });
  route('dbWrite', 'collectionItem', 'createMany');
  route('dbWrite', 'collectionItem', 'deleteMany');
  for (const client of ['dbRead', 'dbWrite'] as const)
    dbMock[client].$queryRaw.mockImplementation(((...args: Parameters<typeof prisma.$queryRaw>) =>
      prisma.$queryRaw(...args)) as never);
});
afterAll(() => harness.stop());

beforeEach(async () => {
  await harness.pg.exec(`
    DELETE FROM "CollectionItem"; DELETE FROM "Collection"; DELETE FROM "Image"; DELETE FROM "Post";
    DELETE FROM "UserEngagement"; DELETE FROM "User";
    INSERT INTO "User" (id, username) VALUES
      (${CREATOR}, 'creator'), (${LISTENER}, 'listener'), (${BLOCKED_LISTENER}, 'blocked');
    INSERT INTO "UserEngagement" ("userId", "targetUserId", type) VALUES
      (${CREATOR}, ${BLOCKED_LISTENER}, 'Block');
    INSERT INTO "Post" (id, "userId", "publishedAt") VALUES
      (1, ${CREATOR}, now() - interval '1 day'), (2, ${CREATOR}, now() + interval '1 day');
    INSERT INTO "Image" (id, "userId", "postId", type) VALUES
      (${SONG}, ${CREATOR}, 1, 'audio'), (${PICTURE}, ${CREATOR}, 1, 'image'),
      (${SCHEDULED_SONG}, ${CREATOR}, 2, 'audio');
  `);
});

const caller = (
  userId: number,
  { music = true, scopedKey = false }: { music?: boolean; scopedKey?: boolean } = {}
) =>
  userRouter.createCaller({
    acceptableOrigin: true,
    user: { id: userId, isModerator: false, username: 'u', muted: false, onboarding: 0xff },
    apiKeyId: scopedKey ? 1 : null,
    ...(scopedKey && { apiKeyType: 'User', subject: { type: 'apiKey', id: 1 } }),
    tokenScope: scopedKey ? TokenScope.SocialWrite | TokenScope.UserRead : TokenScope.Full,
    req: { headers: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: { music },
    track: { userActivity: vi.fn() },
  } as never);

const likedSongIds = async (userId: number) => {
  const { rows } = await harness.pg.query<{ imageId: number }>(
    `SELECT ci."imageId" FROM "CollectionItem" ci JOIN "Collection" c ON c.id = ci."collectionId"
     WHERE c."userId" = $1 AND c.type = 'Music' AND c.mode = 'Bookmark' ORDER BY ci.id`,
    [userId]
  );
  return rows.map((r) => r.imageId);
};
const collectionTypes = async (userId: number) => {
  const { rows } = await harness.pg.query<{ type: string; name: string }>(
    `SELECT type, name FROM "Collection" WHERE "userId" = $1 ORDER BY type`,
    [userId]
  );
  return rows;
};

describe('user.toggleBookmarkedSong', () => {
  it("adds a song to the user's Liked Songs, then removes it", async () => {
    await expect(caller(LISTENER).toggleBookmarkedSong({ id: SONG })).resolves.toBe(true);
    expect(await likedSongIds(LISTENER)).toEqual([SONG]);
    expect(await caller(LISTENER).getBookmarkedSongs()).toEqual([SONG]);
    expect(await collectionTypes(LISTENER)).toEqual([{ type: 'Music', name: 'Liked Songs' }]);

    await expect(caller(LISTENER).toggleBookmarkedSong({ id: SONG })).resolves.toBe(false);
    expect(await likedSongIds(LISTENER)).toEqual([]);
    expect(await caller(LISTENER).getBookmarkedSongs()).toEqual([]);
  });

  it('sets the state it is given instead of flipping, so a stale heart cannot undo a save', async () => {
    await caller(LISTENER).toggleBookmarkedSong({ id: SONG, setTo: true });
    await caller(LISTENER).toggleBookmarkedSong({ id: SONG, setTo: true });
    expect(await likedSongIds(LISTENER)).toEqual([SONG]);

    await caller(LISTENER).toggleBookmarkedSong({ id: SONG, setTo: false });
    await caller(LISTENER).toggleBookmarkedSong({ id: SONG, setTo: false });
    expect(await likedSongIds(LISTENER)).toEqual([]);
  });

  it('refuses a caller without music and writes nothing', async () => {
    await expect(
      caller(LISTENER, { music: false }).toggleBookmarkedSong({ id: SONG })
    ).rejects.toMatchObject({ message: SONGS_UNAVAILABLE_MESSAGE });
    expect(await collectionTypes(LISTENER)).toEqual([]);
  });

  it('refuses a picture', async () => {
    await expect(caller(LISTENER).toggleBookmarkedSong({ id: PICTURE })).rejects.toThrow(
      'Only songs can be saved to Liked Songs'
    );
    expect(await likedSongIds(LISTENER)).toEqual([]);
  });

  it('refuses a listener the creator blocked', async () => {
    await expect(caller(BLOCKED_LISTENER).toggleBookmarkedSong({ id: SONG })).rejects.toMatchObject(
      { code: 'NOT_FOUND' }
    );
    expect(await likedSongIds(BLOCKED_LISTENER)).toEqual([]);
  });

  it('lets the owner save their own scheduled song only with the owner view', async () => {
    await expect(
      caller(CREATOR, { scopedKey: true }).toggleBookmarkedSong({ id: SCHEDULED_SONG })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await likedSongIds(CREATOR)).toEqual([]);

    await expect(caller(CREATOR).toggleBookmarkedSong({ id: SCHEDULED_SONG })).resolves.toBe(true);
    expect(await likedSongIds(CREATOR)).toEqual([SCHEDULED_SONG]);
  });
});

describe('user.getBookmarkedSongs', () => {
  it('returns nothing and creates nothing before the first save', async () => {
    expect(await caller(LISTENER).getBookmarkedSongs()).toEqual([]);
    expect(await collectionTypes(LISTENER)).toEqual([]);
  });
});

describe('user.getBookmarkCollections', () => {
  const types = (rows: { type: string | null }[]) => rows.map((r) => r.type).sort();

  it('creates Liked Songs for a music user, beside Liked Models and Bookmarked Articles', async () => {
    expect(types(await caller(LISTENER).getBookmarkCollections())).toEqual([
      'Article',
      'Model',
      'Music',
    ]);
    expect(await collectionTypes(LISTENER)).toEqual([
      { type: 'Model', name: 'Liked Models' },
      { type: 'Article', name: 'Bookmarked Articles' },
      { type: 'Music', name: 'Liked Songs' },
    ]);
  });

  it('creates no Liked Songs without music', async () => {
    expect(types(await caller(LISTENER, { music: false }).getBookmarkCollections())).toEqual([
      'Article',
      'Model',
    ]);
  });

  it("returns every collection when the replica hasn't seen a Liked Songs row the primary has", async () => {
    await caller(LISTENER).getBookmarkCollections();
    const replica = dbMock.dbRead.collection.findMany.getMockImplementation()!;
    dbMock.dbRead.collection.findMany.mockImplementationOnce((async (args: object) =>
      ((await replica(args as never)) as { type: string }[]).filter(
        (c) => c.type !== 'Music'
      )) as never);

    expect(types(await caller(LISTENER).getBookmarkCollections())).toEqual([
      'Article',
      'Model',
      'Music',
    ]);
  });

  it('returns Liked Songs when another request created it first', async () => {
    await caller(LISTENER).getBookmarkCollections();
    const replica = dbMock.dbRead.collection.findMany.getMockImplementation()!;
    dbMock.dbRead.collection.findMany.mockImplementationOnce((async (args: object) =>
      ((await replica(args as never)) as { type: string }[]).filter(
        (c) => c.type !== 'Music'
      )) as never);
    dbMock.dbWrite.collection.findFirst.mockResolvedValueOnce(null as never);
    dbMock.dbWrite.collection.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      })
    );

    expect(types(await caller(LISTENER).getBookmarkCollections())).toEqual([
      'Article',
      'Model',
      'Music',
    ]);
  });

  it('still returns the other collections when creating Liked Songs fails', async () => {
    await caller(LISTENER, { music: false }).getBookmarkCollections();
    dbMock.dbWrite.collection.create.mockRejectedValueOnce(new Error('primary unavailable'));

    expect(types(await caller(LISTENER).getBookmarkCollections())).toEqual(['Article', 'Model']);
    expect(await collectionTypes(LISTENER)).toEqual([
      { type: 'Model', name: 'Liked Models' },
      { type: 'Article', name: 'Bookmarked Articles' },
    ]);
  });
});
