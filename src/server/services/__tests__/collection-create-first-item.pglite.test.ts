import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { upsertCollection } = await import('~/server/services/collection.service');

const OWNER_ID = 4944;

const SCHEMA = `
  CREATE TYPE "CollectionWriteConfiguration" AS ENUM ('Private', 'Public', 'Review');
  CREATE TYPE "CollectionReadConfiguration" AS ENUM ('Private', 'Public', 'Unlisted');
  CREATE TYPE "CollectionType" AS ENUM ('Model', 'Article', 'Post', 'Image', 'Model3D');
  CREATE TYPE "CollectionMode" AS ENUM ('Contest', 'Bookmark');
  CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
  CREATE TYPE "CollectionItemStatus" AS ENUM ('ACCEPTED', 'REVIEW', 'REJECTED');
  CREATE TYPE "CollectionItemRejectionReason" AS ENUM
    ('OffTopic', 'WrongFormat', 'Duplicate', 'Quality', 'RulesViolation', 'Other', 'Automated');
  CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');
  CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
  CREATE TYPE "ImageIngestionStatus" AS ENUM
    ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');

  CREATE TABLE "User" (id int PRIMARY KEY);
  CREATE TABLE "Image" (
    id serial PRIMARY KEY,
    "userId" int,
    "postId" int,
    url text NOT NULL,
    type "MediaType" NOT NULL DEFAULT 'image',
    ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Pending'
  );
  CREATE TABLE "ServiceDealFileEntry" ("imageId" int, "scanKey" text);
  CREATE TABLE "ServiceDealFile" ("imageId" int, "scanKey" text);
  CREATE TABLE "ServiceDealReviewImage" ("imageId" int);
  CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int NOT NULL);
  CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int NOT NULL);
  CREATE TABLE "Article" (id int PRIMARY KEY, "userId" int NOT NULL);
  CREATE TABLE "Model3D" (id int PRIMARY KEY, "userId" int NOT NULL);

  CREATE TABLE "Collection" (
    id serial PRIMARY KEY,
    "createdAt" timestamp DEFAULT now(),
    "updatedAt" timestamp,
    name text NOT NULL,
    description text,
    nsfw boolean DEFAULT false,
    "userId" int NOT NULL REFERENCES "User"(id),
    "imageId" int REFERENCES "Image"(id),
    write "CollectionWriteConfiguration" NOT NULL DEFAULT 'Private',
    read "CollectionReadConfiguration" NOT NULL DEFAULT 'Private',
    type "CollectionType",
    mode "CollectionMode",
    metadata jsonb NOT NULL DEFAULT '{}',
    availability "Availability" NOT NULL DEFAULT 'Public',
    "nsfwLevel" int NOT NULL DEFAULT 0,
    "moderatorNsfwLevel" int,
    "moderatorNsfwLevelBasis" int,
    "collaborationDisabledAt" timestamp,
    "archivedAt" timestamp
  );
  CREATE TABLE "CollectionItem" (
    id serial PRIMARY KEY,
    "createdAt" timestamp DEFAULT now(),
    "updatedAt" timestamp,
    "collectionId" int NOT NULL REFERENCES "Collection"(id),
    "articleId" int,
    "postId" int,
    "imageId" int,
    "modelId" int,
    "model3dId" int,
    "addedById" int,
    "reviewedById" int,
    "reviewedAt" timestamp,
    note text,
    status "CollectionItemStatus" NOT NULL DEFAULT 'ACCEPTED',
    "rejectionReason" "CollectionItemRejectionReason",
    "rejectionDetail" text,
    "tagId" int
  );
  CREATE TABLE "CollectionContributor" (
    "createdAt" timestamp DEFAULT now(),
    "updatedAt" timestamp,
    "userId" int NOT NULL,
    "collectionId" int NOT NULL REFERENCES "Collection"(id),
    permissions "CollectionContributorPermission"[] NOT NULL,
    PRIMARY KEY ("userId", "collectionId")
  );
`;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
  await h.pg.exec(`
    INSERT INTO "User" (id) VALUES (${OWNER_ID});
    INSERT INTO "Model" VALUES (11, ${OWNER_ID});
    INSERT INTO "Post" VALUES (12, ${OWNER_ID});
    INSERT INTO "Article" VALUES (13, ${OWNER_ID});
    INSERT INTO "Model3D" VALUES (14, ${OWNER_ID});
    INSERT INTO "Image" (id, "userId", url) VALUES (15, ${OWNER_ID}, 'owner-image');
  `);
});
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  for (const db of [dbMock.dbRead, dbMock.dbWrite])
    db.$queryRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
  dbMock.dbWrite.collection.create.mockImplementation(((args: never) =>
    h.prisma.collection.create(args)) as never);
  await h.pg.exec(`TRUNCATE "CollectionItem", "CollectionContributor", "Collection" CASCADE;`);
});

// The input a tRPC caller sends, plus what the router adds from the session.
const create = (item: Record<string, number>, type: string) =>
  upsertCollection({
    input: {
      name: 'Saved',
      read: 'Private',
      write: 'Private',
      type,
      ...item,
      userId: OWNER_ID,
      isModerator: true,
      isMember: true,
      ownerView: true,
    },
  } as never);

const items = async () =>
  (
    await h.pg.query(
      `SELECT "collectionId", "modelId", "postId", "articleId", "model3dId", "imageId", "addedById"
       FROM "CollectionItem"`
    )
  ).rows;

describe('creating a collection with its first item, through the real Prisma client', () => {
  it.each([
    ['Model', { modelId: 11 }],
    ['Post', { postId: 12 }],
    ['Article', { articleId: 13 }],
    ['Model3D', { model3dId: 14 }],
    ['Image', { imageId: 15 }],
  ])('stores a %s collection with that item', async (type, item) => {
    const collection = await create(item, type);

    expect(await items()).toEqual([
      {
        collectionId: collection.id,
        modelId: null,
        postId: null,
        articleId: null,
        model3dId: null,
        imageId: null,
        ...item,
        addedById: OWNER_ID,
      },
    ]);
  });

  it('stores no item for a collection created without one', async () => {
    await create({}, 'Model');

    expect(await items()).toEqual([]);
  });
});
