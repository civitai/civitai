import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  getUnclaimedMilestoneCounts,
  participationAvailableQuery,
} from '~/server/events/tree-farm/boards.service';
import { cosmeticQueryPasses } from '~/server/services/cosmetic.service';
import {
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';

/**
 * Who a claim notice goes to: exactly the users the milestone cosmetics' availableQuery lets claim,
 * counted by the opened rewards they do not own yet. Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "User" (
    id int PRIMARY KEY, "createdAt" timestamp(3) NOT NULL DEFAULT '2020-01-01', "bannedAt" timestamp(3),
    "deletedAt" timestamp(3), flags int NOT NULL DEFAULT 0, meta jsonb NOT NULL DEFAULT '{}',
    muted boolean NOT NULL DEFAULT false
  );
  CREATE TABLE "EventTree" (
    id int PRIMARY KEY, event text NOT NULL, status text NOT NULL, "imageId" int, "shippedAt" timestamp(3)
  );
  CREATE TABLE "Placement" (
    id serial PRIMARY KEY, surface text NOT NULL, "targetType" text NOT NULL, "targetId" int NOT NULL,
    "placerId" int NOT NULL, status text NOT NULL, data jsonb NOT NULL, "createdAt" timestamp(3) NOT NULL
  );
  CREATE TABLE "UserCosmetic" (
    "userId" int NOT NULL, "cosmeticId" int NOT NULL, "claimKey" text NOT NULL DEFAULT 'claimed',
    PRIMARY KEY ("userId", "cosmeticId", "claimKey")
  );
`;

const AFTER_START = new Date(START.getTime() + 60 * 60 * 1000);
const PARTICIPANT = 1;
const BYSTANDER = 2;
const MUTED = 3;
const BANNED = 4;
const ON_FAILED_TREE = 5;
const PENDING = 6;
const OWNS_ONE = 7;
const BEFORE_START = 8;
const ALL = [
  PARTICIPANT,
  BYSTANDER,
  MUTED,
  BANNED,
  ON_FAILED_TREE,
  PENDING,
  OWNS_ONE,
  BEFORE_START,
];

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

const place = (placerId: number, imageId: number, status = 'approved', createdAt = AFTER_START) =>
  h.pg.query(
    `INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", status, data, "createdAt")
     VALUES ('sticker', 'image', $1, $2, $3, $4, $5)`,
    [imageId, placerId, status, JSON.stringify({ event: EVENT }), createdAt]
  );

beforeEach(async () => {
  for (const root of [dbMock.dbRead, dbMock.dbWrite]) {
    root.$queryRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
    root.$queryRawUnsafe.mockImplementation(((...args: never[]) =>
      (h.prisma.$queryRawUnsafe as (...a: never[]) => unknown)(...args)) as never);
  }
  await h.pg.exec(`TRUNCATE "User", "EventTree", "Placement", "UserCosmetic"`);
  await h.pg.exec(`INSERT INTO "User" (id) VALUES ${ALL.map((id) => `(${id})`).join(', ')}`);
  await h.pg.query(`UPDATE "User" SET muted = true WHERE id = $1`, [MUTED]);
  await h.pg.query(`UPDATE "User" SET "bannedAt" = now() WHERE id = $1`, [BANNED]);
  await h.pg.query(
    `INSERT INTO "EventTree" (id, event, status, "imageId") VALUES (1, $1, 'shipped', 501), (2, $1, 'failed', 502)`,
    [EVENT]
  );
  for (const id of [PARTICIPANT, MUTED, BANNED, OWNS_ONE]) await place(id, 501);
  await place(ON_FAILED_TREE, 502);
  await place(PENDING, 501, 'pending');
  await place(BEFORE_START, 501, 'approved', new Date(START.getTime() - 60_000));
  await h.pg.query(`INSERT INTO "UserCosmetic" ("userId", "cosmeticId") VALUES ($1, 1000)`, [
    OWNS_ONE,
  ]);
});

describe('getUnclaimedMilestoneCounts', () => {
  it('counts, per eligible user, the given rewards they do not own; owners of all are left out', async () => {
    const rows = await getUnclaimedMilestoneCounts([1000, 1001]);
    expect(rows.sort((a, b) => a.userId - b.userId)).toEqual([
      { userId: PARTICIPANT, unclaimed: 2 },
      { userId: OWNS_ONE, unclaimed: 1 },
    ]);
    expect(await getUnclaimedMilestoneCounts([1000])).toEqual([
      { userId: PARTICIPANT, unclaimed: 1 },
    ]);
  });

  it('picks exactly the users the availableQuery lets claim', async () => {
    const listed = new Set((await getUnclaimedMilestoneCounts([9999])).map((r) => r.userId));
    const query = participationAvailableQuery();
    const passes = await Promise.all(ALL.map((id) => cosmeticQueryPasses(query, id)));
    expect(ALL.map((id) => listed.has(id))).toEqual(passes);
    // Both sides agree on someone, so the comparison is not two empty lists.
    expect(passes.filter(Boolean)).toHaveLength(2);
  });

  it('queries nothing for no rewards', async () => {
    expect(await getUnclaimedMilestoneCounts([])).toEqual([]);
  });
});
