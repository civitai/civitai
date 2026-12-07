import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { NsfwLevel } from '~/server/common/enums';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

/**
 * The raw-SQL list surfaces rate a crucible by its starting images as well as its own level: one
 * starting image in the viewer's levels is enough, and none leaves the crucible to its own level.
 * Runs the featured-crucible query as written against real Postgres. Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { getFeaturedCrucible } = await import('~/server/services/crucible.service');

const PG = NsfwLevel.PG;
const R = NsfwLevel.R;
let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error');
    CREATE TYPE "CrucibleIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error');
    CREATE TYPE "CrucibleStatus" AS ENUM ('Pending', 'Active', 'Completed', 'Cancelled');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, url text, ingestion "ImageIngestionStatus" DEFAULT 'Scanned',
      "nsfwLevel" int DEFAULT 1, "needsReview" text, "tosViolation" boolean DEFAULT false,
      "modelRestricted" boolean NOT NULL DEFAULT false, "blockedFor" text,
      minor boolean NOT NULL DEFAULT false, "acceptableMinor" boolean NOT NULL DEFAULT false,
      poi boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "Crucible" (
      id int PRIMARY KEY, name text, description text, "userId" int, "imageId" int,
      status "CrucibleStatus" DEFAULT 'Active', "endAt" timestamptz,
      ingestion "CrucibleIngestionStatus" DEFAULT 'Scanned', "nsfwLevel" int,
      "textNsfw" boolean DEFAULT false, "entryFee" int DEFAULT 0, "seededPrizePool" int,
      "startingImageNsfwLevel" int NOT NULL DEFAULT 0
    );
    CREATE TABLE "CrucibleEntry" (id int PRIMARY KEY, "crucibleId" int, "buzzTransactionId" text);
    INSERT INTO "Image" (id, "nsfwLevel") VALUES (1, ${PG});
  `);
  const raw = pgliteRaw(pg);
  dbMock.dbRead.$queryRaw.mockImplementation(raw.queryRaw as never);
});
afterAll(async () => pg.close());
beforeEach(async () => pg.exec('DELETE FROM "Crucible"'));

const crucible = (id: number, prize: number, nsfwLevel: number, startingImageNsfwLevel: number) =>
  pg.query(
    `INSERT INTO "Crucible" (id, name, "userId", "imageId", "nsfwLevel", "seededPrizePool", "startingImageNsfwLevel")
     VALUES ($1, 'c', 1, 1, $2, $3, $4)`,
    [id, nsfwLevel, prize, startingImageNsfwLevel]
  );
const featuredFor = async (browsingLevel: number) =>
  (await getFeaturedCrucible({ browsingLevel }))?.id ?? null;

describe('list surfaces and starting images', () => {
  it('hides a crucible none of whose starting images fit the viewer, and shows it to one they fit', async () => {
    await crucible(1, 300, PG | R, R);
    await crucible(2, 100, PG, 0);

    expect(await featuredFor(PG)).toBe(2);
    expect(await featuredFor(PG | R)).toBe(1);
  });

  it('shows a crucible with one starting image in the viewer levels', async () => {
    await crucible(1, 300, PG | R, PG | R);
    await crucible(2, 100, PG, 0);

    expect(await featuredFor(PG)).toBe(1);
  });

  it('leaves a crucible with no usable starting images to its own level', async () => {
    await crucible(1, 300, PG | R, 0);

    expect(await featuredFor(PG)).toBe(1);
    await pg.query(`UPDATE "Crucible" SET "nsfwLevel" = $1`, [R]);
    expect(await featuredFor(PG)).toBe(null);
  });
});
