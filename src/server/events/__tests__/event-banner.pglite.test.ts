import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/logging.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { eventEngine } from '~/server/events';
import { holiday2024 } from '~/server/events/holiday2024.event';

/** The event banner read, with its real SQL against an in-process Postgres. Ids are invented. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "User" (id int PRIMARY KEY, username text);
    CREATE TABLE "Collection" (id int PRIMARY KEY, "userId" int NOT NULL, name text NOT NULL);
    CREATE TABLE "Image" (
      id int PRIMARY KEY, url text NOT NULL, "userId" int NOT NULL, "nsfwLevel" int NOT NULL,
      "modelRestricted" boolean NOT NULL DEFAULT false,
      ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
      "blockedFor" text, "needsReview" text
    );
    CREATE TABLE "CollectionItem" (
      "collectionId" int NOT NULL, "imageId" int NOT NULL, "createdAt" timestamp NOT NULL
    );
  `);
});
afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`
    TRUNCATE "User", "Collection", "Image", "CollectionItem";
    INSERT INTO "User" VALUES (1, 'artist');
    INSERT INTO "Collection" VALUES (10, -1, '${holiday2024.coverImageCollection}');
  `);
  dbMock.dbRead.$queryRaw.mockImplementation(pgliteRaw(db).queryRaw as never);
  vi.spyOn(eventEngine, 'assertReadable').mockResolvedValue({} as never);
});

/** Adds a banner image to the event's collection; the newest one is the banner. */
async function addBanner(id: number, image: Record<string, unknown> = {}, minutesAgo = 0) {
  const row = { nsfwLevel: 1, ingestion: 'Scanned', blockedFor: null, needsReview: null, ...image };
  await db.query(
    `INSERT INTO "Image" (id, url, "userId", "nsfwLevel", ingestion, "blockedFor", "needsReview")
     VALUES ($1, $2, 1, $3, $4, $5, $6)`,
    [id, `banner-${id}`, row.nsfwLevel, row.ingestion, row.blockedFor, row.needsReview]
  );
  await db.query(
    `INSERT INTO "CollectionItem" VALUES (10, $1, now() - make_interval(mins => $2::int))`,
    [id, minutesAgo]
  );
}

const banner = async () =>
  (await eventEngine.getEventData(holiday2024.name, undefined, holiday2024.startDate)).coverImage;

describe('event banner', () => {
  it('shows the newest banner image that passes the rule (control)', async () => {
    await addBanner(1, {}, 10);
    await addBanner(2);

    expect(await banner()).toBe('banner-2');
  });

  it.each<[string, Record<string, unknown>]>([
    ['a block reason', { blockedFor: 'reason' }],
    ['a Blocked scan', { ingestion: 'Blocked' }],
    ['the blocked level', { nsfwLevel: 32 }],
    ['a review flag', { needsReview: 'tag' }],
  ])('passes over a newer banner that has %s', async (_, image) => {
    await addBanner(1, {}, 10);
    await addBanner(2, image);

    expect(await banner()).toBe('banner-1');
  });
});
