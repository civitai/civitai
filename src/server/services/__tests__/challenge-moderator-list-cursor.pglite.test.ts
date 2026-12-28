import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { getModeratorChallenges } from '~/server/services/challenge.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

// Ids deliberately out of startsAt order, with three challenges sharing one startsAt.
const ROWS: [id: number, startsAt: string][] = [
  [4, '2026-03-03T00:00:00.000Z'],
  [9, '2026-03-02T00:00:00.000Z'],
  [2, '2026-03-02T00:00:00.000Z'],
  [7, '2026-03-02T00:00:00.000Z'],
  [1, '2026-03-01T12:00:00.123Z'],
  [8, '2026-02-01T00:00:00.000Z'],
  [3, '2026-01-01T00:00:00.000Z'],
];
// ORDER BY startsAt DESC, id DESC
const EXPECTED = [4, 9, 7, 2, 1, 8, 3];

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "ChallengeStatus" AS ENUM ('Scheduled', 'Active', 'Completed', 'Cancelled');
    CREATE TYPE "ChallengeSource" AS ENUM ('System', 'Mod', 'User');
    CREATE TYPE "ChallengeReviewCostType" AS ENUM ('None', 'PerEntry', 'Flat');
    CREATE TABLE "User" (id int PRIMARY KEY, username text);
    CREATE TABLE "CollectionItem" ("collectionId" int, status text);
    CREATE TABLE "Challenge" (
      id int PRIMARY KEY, title text NOT NULL DEFAULT 't', theme text,
      "startsAt" timestamp(3) NOT NULL, "endsAt" timestamp(3) NOT NULL DEFAULT now(),
      "visibleAt" timestamp(3) NOT NULL DEFAULT now(),
      status "ChallengeStatus" NOT NULL DEFAULT 'Scheduled',
      source "ChallengeSource" NOT NULL DEFAULT 'System',
      "prizePool" int NOT NULL DEFAULT 0,
      "reviewCostType" "ChallengeReviewCostType" NOT NULL DEFAULT 'None',
      "reviewCost" int NOT NULL DEFAULT 0, "collectionId" int, "createdById" int NOT NULL DEFAULT 1
    );
    INSERT INTO "User" (id, username) VALUES (1, 'mod');
    INSERT INTO "Challenge" (id, "startsAt") VALUES
      ${ROWS.map(([id, startsAt]) => `(${id}, '${startsAt}')`).join(', ')};
  `);
  dbMock.dbRead.$queryRaw.mockImplementation(((...args: Parameters<typeof h.prisma.$queryRaw>) =>
    h.prisma.$queryRaw(...args)) as never);
});
afterAll(() => h?.stop());

describe('getModeratorChallenges paging', () => {
  it('returns every challenge exactly once, in list order, when paged two at a time', async () => {
    const seen: number[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < ROWS.length; page++) {
      const result = await getModeratorChallenges({ limit: 2, cursor });
      seen.push(...result.items.map((c) => c.id));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(EXPECTED);
  });
});
