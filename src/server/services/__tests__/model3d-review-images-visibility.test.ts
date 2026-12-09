import { postModelTablesSql, serverCopyTablesSql } from '@civitai/db-queries/test/image-uses';
import { WITHHELD_RULE_TABLES_SQL } from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { NsfwLevel } from '~/server/common/enums';
import { getModel3DReviews } from '~/server/services/model3d-review.service';

/**
 * A 3D model's review list shows the images on each review's post only where the image feed's
 * visibility rule (`getImageIdsVisibleToViewer`) lets the viewer open them, run against real rows.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const OWNER = 10;
const STRANGER = 20;

const SCHEMA = `
  CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
  CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
  CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');
  CREATE TABLE "ServiceDealReviewImage" ("reviewId" int NOT NULL, "imageId" int NOT NULL);
    CREATE TABLE "Image" (
    minor boolean DEFAULT false,
    id int PRIMARY KEY, "userId" int NOT NULL, "postId" int, "nsfwLevel" int DEFAULT 1,
    "needsReview" text, "blockedFor" text, ingestion "ImageIngestionStatus" DEFAULT 'Scanned',
    "nsfwLevelLocked" boolean DEFAULT false, metadata jsonb NOT NULL DEFAULT '{}', "scanJobs" jsonb, "acceptableMinor" boolean NOT NULL DEFAULT false,
    "modelRestricted" boolean NOT NULL DEFAULT false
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
  CREATE TABLE "Collection" (id int PRIMARY KEY, "userId" int NOT NULL);
  CREATE TABLE "CollectionItem" (
    id serial PRIMARY KEY, "collectionId" int NOT NULL, "imageId" int, "addedById" int,
    status text NOT NULL
  );
  ${serverCopyTablesSql};
    ${postModelTablesSql};
    ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS url text;
  `;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(SCHEMA + WITHHELD_RULE_TABLES_SQL);
  await db.exec(`
    CREATE TYPE "UserEngagementType" AS ENUM ('Follow', 'Hide', 'Block');
    ALTER TABLE "User" ADD COLUMN IF NOT EXISTS username text;
    CREATE TABLE "UserEngagement" ("userId" int, "targetUserId" int, type "UserEngagementType");`);
  await db.exec(`
    INSERT INTO "Post" (id, "userId", "publishedAt") VALUES (1, ${OWNER}, now() - interval '1 day');
    INSERT INTO "Image" (id, "userId", "postId", "nsfwLevel", ingestion, "blockedFor") VALUES
      (101, ${OWNER}, 1, 1, 'Scanned', NULL),
      (102, ${OWNER}, 1, ${NsfwLevel.Blocked}, 'Blocked', 'moderated'),
      (103, ${OWNER}, 1, 1, 'Pending', NULL),
      (104, ${OWNER}, 1, 1, 'Blocked', NULL),
      (105, ${OWNER}, 1, ${NsfwLevel.R}, 'Scanned', NULL),
      (106, ${OWNER}, 1, 0, 'Scanned', NULL);`);
  const raw = pgliteRaw(db);
  const query = ((s: TemplateStringsArray, ...v: unknown[]) => raw.queryRaw(s, ...v)) as never;
  dbMock.dbRead.$queryRaw.mockImplementation(query);
  dbMock.dbWrite.$queryRaw.mockImplementation(query);
});
afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  dbMock.dbRead.model3D.findFirst.mockResolvedValue({ id: 1 } as never);
  dbMock.dbRead.model3DReview.count.mockResolvedValue(1 as never);
  dbMock.dbRead.model3DReview.findMany.mockResolvedValue([
    {
      id: 1,
      model3dId: 1,
      userId: OWNER,
      post: {
        id: 1,
        images: [
          [101, NsfwLevel.PG],
          [102, NsfwLevel.Blocked],
          [103, NsfwLevel.PG],
          [104, NsfwLevel.PG],
          [105, NsfwLevel.R],
          [106, 0],
        ].map(([id, nsfwLevel]) => ({ id, nsfwLevel, userId: OWNER })),
      },
    },
  ] as never);
});

const reviewImageIds = async (
  user?: { id: number; isModerator?: boolean },
  { asModerator = false, asOwner = true, browsingLevel = NsfwLevel.PG } = {}
) => {
  const { items } = await getModel3DReviews({
    input: { model3dId: 1, limit: 10, page: 1 },
    user: user as never,
    browsingLevel,
    asModerator,
    asOwner,
  });
  return items[0].post?.images.map((image) => image.id);
};

it('leaves a Blocked and an unscanned review image out for a stranger and a signed-out viewer', async () => {
  expect(await reviewImageIds({ id: STRANGER })).toEqual([101]);
  expect(await reviewImageIds()).toEqual([101]);
});

it('shows its uploader the unscanned image but neither Blocked one, whose url it would carry', async () => {
  expect(await reviewImageIds({ id: OWNER })).toEqual([101, 103, 106]);
});

it("holds review images to the viewer's level, keeping only the uploader's own unrated one", async () => {
  expect(await reviewImageIds({ id: STRANGER })).not.toContain(105);
  const mature = NsfwLevel.PG | NsfwLevel.R;
  expect(await reviewImageIds({ id: STRANGER }, { browsingLevel: mature })).toEqual([101, 105]);
  expect(await reviewImageIds({ id: OWNER }, { browsingLevel: mature })).toEqual([
    101, 103, 105, 106,
  ]);
});

it('keeps all of them for a moderator', async () => {
  expect(await reviewImageIds({ id: 99, isModerator: true }, { asModerator: true })).toEqual([
    101, 102, 103, 104, 105, 106,
  ]);
});

it('keeps them from their uploader on a scoped key', async () => {
  expect(await reviewImageIds({ id: OWNER }, { asOwner: false })).toEqual([101]);
});
