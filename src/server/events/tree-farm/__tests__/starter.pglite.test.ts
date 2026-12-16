import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  claimTreeFarmStarter,
  TREE_FARM_STARTER_CLAIM_KEY,
} from '~/server/events/tree-farm/starter.service';
import { canHangTreeFarm } from '~/server/events/tree-farm/tree-farm.service';
import { TREE_FARM_2026_EVENT as EVENT } from '~/shared/constants/treefarm2026.constants';
import { UserFlag } from '~/shared/constants/user-flags.constants';

/**
 * The one-starter-per-user claim against real rows. Ids are invented. Not covered here: two claims at
 * once. PGlite serves one connection, so lockItemHolder cannot be raced; the "none yet" check runs
 * inside that lock, which is what stops two different starters.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "User" (
    id int PRIMARY KEY, "createdAt" timestamp(3) NOT NULL DEFAULT '2020-01-01', "bannedAt" timestamp(3),
    "deletedAt" timestamp(3), flags int NOT NULL DEFAULT 0, meta jsonb NOT NULL DEFAULT '{}',
    muted boolean NOT NULL DEFAULT false
  );
  CREATE TABLE "Cosmetic" (id int PRIMARY KEY, data jsonb NOT NULL DEFAULT '{}');
  CREATE TABLE "UserCosmetic" (
    "userId" int NOT NULL, "cosmeticId" int NOT NULL, "claimKey" text NOT NULL DEFAULT 'claimed',
    "obtainedAt" timestamp(3) NOT NULL DEFAULT now(), PRIMARY KEY ("userId", "cosmeticId", "claimKey")
  );
`;

const PLAYER = 1;
const BANNED = 2;
const MUTED = 3;
const PARTICIPATION_BANNED = 4;
const EXCLUDED_FROM_EVENTS = 5;
const DELETED = 6;
const MEMORIALIZED = 7;
const STARTERS = [101, 102];
const NOT_A_STARTER = 201;
// Starter-flagged but not an ornament, so it could never hang on a tree.
const NOT_AN_ORNAMENT = 202;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  // The service talks to dbWrite; here it is a real Prisma client on PGlite, with real transactions.
  dbMock.dbWrite.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) =>
    h.prisma.$transaction((tx) => fn(tx) as never)) as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(((...args: unknown[]) =>
    (h.prisma.$queryRaw as (...a: unknown[]) => unknown)(...args)) as never);
  await h.pg.exec(`TRUNCATE "User", "Cosmetic", "UserCosmetic"`);
  await h.pg.exec(
    `INSERT INTO "User" (id) VALUES (${PLAYER}), (${BANNED}), (${MUTED}), (${PARTICIPATION_BANNED}), (${EXCLUDED_FROM_EVENTS}), (${DELETED}), (${MEMORIALIZED})`
  );
  await h.pg.query(`UPDATE "User" SET meta = $2 WHERE id = $1`, [
    PARTICIPATION_BANNED,
    JSON.stringify({ contestBanDetails: { bannedAt: '2026-11-01T00:00:00Z' } }),
  ]);
  await h.pg.query(`UPDATE "User" SET flags = $2 WHERE id = $1`, [
    EXCLUDED_FROM_EVENTS,
    UserFlag.ExcludeFromEventPoints,
  ]);
  await h.pg.exec(`UPDATE "User" SET "bannedAt" = now() WHERE id = ${BANNED}`);
  await h.pg.exec(`UPDATE "User" SET muted = true WHERE id = ${MUTED}`);
  await h.pg.exec(`UPDATE "User" SET "deletedAt" = now() WHERE id = ${DELETED}`);
  await h.pg.query(`UPDATE "User" SET flags = $2 WHERE id = $1`, [
    MEMORIALIZED,
    UserFlag.Memorialized | UserFlag.ExcludeFromEventPoints,
  ]);
  for (const id of STARTERS)
    await h.pg.query(`INSERT INTO "Cosmetic" (id, data) VALUES ($1, $2)`, [
      id,
      JSON.stringify({ event: EVENT, ornament: true, starter: true }),
    ]);
  await h.pg.query(`INSERT INTO "Cosmetic" (id, data) VALUES ($1, $2)`, [
    NOT_A_STARTER,
    JSON.stringify({ event: EVENT, ornament: true }),
  ]);
  await h.pg.query(`INSERT INTO "Cosmetic" (id, data) VALUES ($1, $2)`, [
    NOT_AN_ORNAMENT,
    JSON.stringify({ event: EVENT, starter: true }),
  ]);
});

const owned = async (userId: number) =>
  (
    await h.pg.query<{ cosmeticId: number; claimKey: string }>(
      `SELECT "cosmeticId", "claimKey" FROM "UserCosmetic" WHERE "userId" = $1`,
      [userId]
    )
  ).rows;

describe('claimTreeFarmStarter', () => {
  it('grants the chosen starter under the starter claim key', async () => {
    expect(await claimTreeFarmStarter({ userId: PLAYER, cosmeticId: STARTERS[0] })).toEqual({
      cosmeticId: STARTERS[0],
    });
    expect(await owned(PLAYER)).toEqual([
      { cosmeticId: STARTERS[0], claimKey: TREE_FARM_STARTER_CLAIM_KEY },
    ]);
  });

  // The UserCosmetic key is per cosmetic, so a second, different starter is what it would let through.
  it('refuses a second starter, even a different one', async () => {
    await claimTreeFarmStarter({ userId: PLAYER, cosmeticId: STARTERS[0] });
    await expect(claimTreeFarmStarter({ userId: PLAYER, cosmeticId: STARTERS[1] })).rejects.toThrow(
      /already picked/
    );
    await h.recover();
    expect(await owned(PLAYER)).toHaveLength(1);
  });

  it.each([
    ['not a starter', NOT_A_STARTER],
    ['a starter that is not an ornament', NOT_AN_ORNAMENT],
  ])('refuses a cosmetic that is %s', async (_, cosmeticId) => {
    await expect(claimTreeFarmStarter({ userId: PLAYER, cosmeticId })).rejects.toThrow(
      /not a starter/
    );
    await h.recover();
    expect(await owned(PLAYER)).toEqual([]);
  });

  // Product decision: only a mute keeps a live account off the trees; the points flag and a
  // participation ban only take the leaderboard (treeFarmCreditSql). Putting either back here
  // reverses that decision, so ask the event owner first.
  it.each([
    ['excluded from event points', EXCLUDED_FROM_EVENTS],
    ['participation-banned', PARTICIPATION_BANNED],
  ])('lets an account %s pick one', async (_, userId) => {
    expect(await claimTreeFarmStarter({ userId, cosmeticId: STARTERS[0] })).toEqual({
      cosmeticId: STARTERS[0],
    });
  });

  it.each([
    ['banned', BANNED],
    ['muted', MUTED],
    ['deleted', DELETED],
    ['memorialized', MEMORIALIZED],
  ])('refuses a user who is %s', async (_, userId) => {
    await expect(claimTreeFarmStarter({ userId, cosmeticId: STARTERS[0] })).rejects.toThrow(
      /can't pick/
    );
    await h.recover();
    expect(await owned(userId)).toEqual([]);
  });
});

// The check every hang, plant and join runs (assertCanPlayTreeFarm), and the shop notice reads. Its
// rule is the product decision above: banned, deleted, memorialized and muted accounts are blocked.
describe('canHangTreeFarm', () => {
  it.each([
    ['in good standing', PLAYER, true],
    ['excluded from event points only', EXCLUDED_FROM_EVENTS, true],
    ['muted', MUTED, false],
    ['banned', BANNED, false],
    ['participation-banned', PARTICIPATION_BANNED, true],
    ['deleted', DELETED, false],
    ['memorialized', MEMORIALIZED, false],
    ['missing', 999, false],
  ])('says an account %s can hang: %s', async (_, userId, expected) => {
    expect(await canHangTreeFarm(userId)).toBe(expected);
  });
});
