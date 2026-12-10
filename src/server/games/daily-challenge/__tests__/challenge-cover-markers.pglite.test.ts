import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { getChallengeById } from '~/server/games/daily-challenge/challenge-helpers';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';

/** The challenge read's cover fields, computed by its real SQL in an in-process Postgres. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const challengeColumns = [
  'title text',
  'description text',
  'theme text',
  'invitation text',
  '"coverImageId" int',
  '"nsfwLevel" int',
  '"allowedNsfwLevel" int',
  '"modelVersionIds" int[]',
  '"collectionId" int',
  '"judgeId" int',
  '"judgingPrompt" text',
  '"judgingEngine" text',
  '"reviewPercentage" int',
  '"maxReviews" int',
  '"maxEntriesPerUser" int',
  'prizes jsonb',
  '"entryPrize" jsonb',
  '"entryPrizeRequirement" int',
  '"prizePool" int',
  '"prizeMode" text',
  '"basePrizePool" int',
  '"buzzPerAction" int',
  '"poolTrigger" text',
  '"maxPrizePool" int',
  '"prizeDistribution" jsonb',
  '"operationBudget" int',
  '"operationSpent" int',
  '"reviewCostType" text',
  '"reviewCost" int',
  '"createdById" int',
  'source text',
  '"buzzType" text',
  'status text',
  'ingestion text',
  '"scannedAt" timestamp',
  '"entryFee" int',
  '"maxParticipants" int',
  '"judgingCategories" jsonb',
  '"eventId" int',
  'metadata jsonb',
];

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "publishedAt" timestamp, availability "Availability" NOT NULL
    );
    CREATE TABLE "Image" (
      id int PRIMARY KEY, url text NOT NULL, hash text, width int, height int,
      ingestion "ImageIngestionStatus" NOT NULL, "nsfwLevel" int NOT NULL,
      "modelRestricted" boolean NOT NULL DEFAULT false, "blockedFor" text, "needsReview" text,
      "tosViolation" boolean NOT NULL DEFAULT false, "acceptableMinor" boolean NOT NULL DEFAULT false,
      minor boolean NOT NULL DEFAULT false, "postId" int
    );
    CREATE TABLE "Challenge" (
      id int PRIMARY KEY, "startsAt" timestamp, "endsAt" timestamp, "visibleAt" timestamp,
      ${challengeColumns.join(',\n      ')}
    );
    CREATE TABLE "CsamReport" (id serial PRIMARY KEY, "userId" int, images jsonb);
  `);
  await applyCsamReportListing((sql) => db.exec(sql));
});
afterAll(() => db.close());

beforeEach(async () => {
  vi.clearAllMocks();
  await db.exec(`TRUNCATE "Image", "Challenge", "Post"`);
  dbMock.dbRead.$queryRaw.mockImplementation(pgliteRaw(db).queryRaw as never);
});

async function challengeWithCover(cover: Record<string, unknown>) {
  const image = {
    ingestion: 'Scanned',
    nsfwLevel: 1,
    blockedFor: null,
    needsReview: null,
    ...cover,
  };
  await db.query(
    `INSERT INTO "Image" (id, url, hash, width, height, ingestion, "nsfwLevel", "blockedFor",
       "needsReview") VALUES (5, 'cover-uuid', 'hash', 640, 480, $1, $2, $3, $4)`,
    [image.ingestion, image.nsfwLevel, image.blockedFor, image.needsReview]
  );
  await db.query(`INSERT INTO "Challenge" (id, title, "coverImageId") VALUES (9, 'C', 5)`);
  return getChallengeById(9);
}

describe('challenge cover fields', () => {
  it('carries a scanned, rated cover with no flag', async () => {
    const challenge = await challengeWithCover({});

    expect(challenge).toMatchObject({
      coverUrl: 'cover-uuid',
      coverImageHash: 'hash',
      coverImageWidth: 640,
      coverImageHeight: 480,
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['a Blocked ingestion', { ingestion: 'Blocked' }],
    ['a block reason', { blockedFor: 'reason' }],
    ['the blocked level', { nsfwLevel: 32 }],
  ])('leaves out every cover field for a cover with %s', async (_, cover) => {
    const challenge = await challengeWithCover(cover);

    expect(challenge).toMatchObject({
      coverUrl: null,
      coverImageHash: null,
      coverImageWidth: null,
      coverImageHeight: null,
    });
  });
});
