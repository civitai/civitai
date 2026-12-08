import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { NsfwLevel } from '~/server/common/enums';
import {
  crucibleCoverListedSql,
  crucibleScannedSql,
} from '~/server/services/crucible-visibility.sql';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { getCrucibles, getFeaturedCrucible } = await import('~/server/services/crucible.service');

const { PG, R, Blocked } = NsfwLevel;

type Cover = {
  ingestion: string;
  nsfwLevel: number;
  needsReview: string | null;
  tosViolation: boolean;
  blockedFor: string | null;
  minor: boolean;
  acceptableMinor: boolean;
  poi: boolean;
};
const CLEAN: Cover = {
  ingestion: 'Scanned',
  nsfwLevel: PG,
  needsReview: null,
  tosViolation: false,
  blockedFor: null,
  minor: false,
  acceptableMinor: false,
  poi: false,
};
// One crucible per cover; each hidden cover fails exactly one condition.
const COVERS: Record<string, Partial<Cover> & { id: number }> = {
  clean: { id: 1 },
  'minor-flagged at PG, as the image feed shows it': { id: 2, minor: true },
  'minor-flagged at R': { id: 10, minor: true, nsfwLevel: R },
  poi: { id: 11, poi: true },
  'a block reason': { id: 12, blockedFor: 'reason' },
  'acceptable-minor': { id: 13, acceptableMinor: true },
  'not scanned': { id: 14, ingestion: 'Pending' },
  unrated: { id: 15, nsfwLevel: 0 },
  Blocked: { id: 16, nsfwLevel: Blocked },
  'in review': { id: 17, needsReview: 'poi' },
  'a ToS violation': { id: 18, tosViolation: true },
};
const LISTED = ['clean', 'minor-flagged at PG, as the image feed shows it'];

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "CrucibleStatus" AS ENUM ('Pending', 'Active', 'Completed', 'Cancelled');
    CREATE TYPE "CrucibleIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error');
    CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL DEFAULT 1, "nsfwLevel" int NOT NULL,
      ingestion "ImageIngestionStatus" NOT NULL, "needsReview" text, "tosViolation" boolean NOT NULL,
      "blockedFor" text, minor boolean NOT NULL, "acceptableMinor" boolean NOT NULL,
      poi boolean NOT NULL, "modelRestricted" boolean NOT NULL DEFAULT false, url text
    );
    CREATE TABLE "Crucible" (
      id int PRIMARY KEY, "userId" int NOT NULL DEFAULT 1, "imageId" int REFERENCES "Image"(id),
      "nsfwLevel" int NOT NULL DEFAULT 1, "contentType" "MediaType" NOT NULL DEFAULT 'image',
      status "CrucibleStatus" NOT NULL DEFAULT 'Active',
      ingestion "CrucibleIngestionStatus" NOT NULL DEFAULT 'Scanned',
      "textNsfw" boolean NOT NULL DEFAULT false, "takenDownAt" timestamp(3),
      "startingImageNsfwLevel" int NOT NULL DEFAULT 0, "eventTags" text[] NOT NULL DEFAULT '{}',
      "prizePool" int NOT NULL DEFAULT 0, "endAt" timestamp(3),
      "createdAt" timestamp(3) NOT NULL DEFAULT now(),
      name text NOT NULL DEFAULT 'c', description text,
      "entryFee" int NOT NULL DEFAULT 0, "seededPrizePool" int NOT NULL DEFAULT 0
    );
    CREATE TABLE "CrucibleEntry" (id int PRIMARY KEY, "crucibleId" int, "buzzTransactionId" text);
  `);
  for (const { id, ...cover } of Object.values(COVERS)) {
    const c = { ...CLEAN, ...cover };
    await h.prisma.$executeRaw`INSERT INTO "Image"
      (id, "nsfwLevel", ingestion, "needsReview", "tosViolation", "blockedFor", minor, "acceptableMinor", poi)
      VALUES (${id}, ${c.nsfwLevel}, ${c.ingestion}::"ImageIngestionStatus", ${c.needsReview},
        ${c.tosViolation}, ${c.blockedFor}, ${c.minor}, ${c.acceptableMinor}, ${c.poi})`;
    // Each crucible its own creator; a hidden one outbids the clean one for the featured slot.
    const prize = id === COVERS.clean.id ? 1 : 100;
    await h.prisma.$executeRaw`INSERT INTO "Crucible" (id, "userId", "imageId", "seededPrizePool")
      VALUES (${id}, ${id}, ${id}, ${prize})`;
  }
  dbMock.dbRead.crucible.findMany.mockImplementation(((args: Prisma.CrucibleFindManyArgs) =>
    h.prisma.crucible.findMany(args)) as never);
  dbMock.dbRead.$queryRaw.mockImplementation(((...args: Parameters<typeof h.prisma.$queryRaw>) =>
    h.prisma.$queryRaw(...args)) as never);
});

afterAll(async () => {
  await h?.stop();
});

const named = (ids: number[]) =>
  Object.entries(COVERS)
    .filter(([, { id }]) => ids.includes(id))
    .map(([name]) => name)
    .sort();

describe('crucible list covers', () => {
  it('the public feed lists a crucible only when its cover may be shown to anyone', async () => {
    const { items } = await getCrucibles({ input: { limit: 50 } as never, select: { id: true } });
    expect(named(items.map((c) => c.id))).toEqual([...LISTED].sort());
  });

  it('the SQL twin, used by the featured and judging lists, keeps the same crucibles', async () => {
    const rows = await h.prisma.$queryRaw<{ id: number }[]>`
      SELECT c.id FROM "Crucible" c JOIN "Image" i ON i.id = c."imageId"
      WHERE ${crucibleScannedSql} AND ${crucibleCoverListedSql}`;
    expect(named(rows.map((r) => r.id))).toEqual([...LISTED].sort());
  });

  it.each(Object.keys(COVERS).filter((name) => !LISTED.includes(name)))(
    'the featured crucible passes over one whose cover is %s',
    async (name) => {
      const others = Object.values(COVERS)
        .map(({ id }) => id)
        .filter((id) => id !== COVERS[name].id && id !== COVERS.clean.id);
      const featured = await getFeaturedCrucible({ excludedUserIds: others });
      expect(featured?.id).toBe(COVERS.clean.id);
    }
  );
});
