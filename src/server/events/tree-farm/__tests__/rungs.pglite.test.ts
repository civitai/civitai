import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  getMyTreeFarmMilestones,
  openReachedRungs,
  participationAvailableQuery,
  TREE_FARM_CLAIM_END,
  TREE_FARM_MILESTONES,
} from '~/server/events/tree-farm/boards.service';
import {
  cosmeticQueryPasses,
  isCosmeticAvailable,
  isCosmeticWindowOpen,
} from '~/server/services/cosmetic.service';
import {
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';

/**
 * Opening milestone cosmetics for claiming, and the event page's answer to "can I claim", against
 * real rows. A grant is permanent, so a rung that opens early or reopens is the costly failure. Ids
 * are invented.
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
  CREATE TABLE "Cosmetic" (
    id int PRIMARY KEY, name text NOT NULL, source text NOT NULL, data jsonb NOT NULL DEFAULT '{}',
    "availableStart" timestamp(3), "availableEnd" timestamp(3), "availableQuery" text
  );
  CREATE TABLE "UserCosmetic" (
    "userId" int NOT NULL, "cosmeticId" int NOT NULL, "claimKey" text NOT NULL DEFAULT 'claimed',
    PRIMARY KEY ("userId", "cosmeticId", "claimKey")
  );
`;

const AFTER_START = new Date(START.getTime() + 60 * 60 * 1000);
const PARTICIPANT = 1;
const BYSTANDER = 2;
const [FIRST, SECOND, THIRD] = TREE_FARM_MILESTONES;
const idOf = (index: number) => 1000 + index;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

const cosmetic = (row: {
  id: number;
  name: string;
  source?: string;
  event?: string;
  start?: Date | null;
  end?: Date | null;
}) =>
  h.pg.query(
    `INSERT INTO "Cosmetic" (id, name, source, data, "availableStart", "availableEnd")
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      row.id,
      row.name,
      row.source ?? 'Claim',
      JSON.stringify({ event: row.event ?? EVENT }),
      row.start ?? null,
      row.end ?? null,
    ]
  );
const rungRow = async (id: number) =>
  (
    await h.pg.query<{
      availableStart: Date | null;
      availableEnd: Date | null;
      availableQuery: string | null;
    }>(`SELECT "availableStart", "availableEnd", "availableQuery" FROM "Cosmetic" WHERE id = $1`, [
      id,
    ])
  ).rows[0];

beforeEach(async () => {
  for (const root of [dbMock.dbRead, dbMock.dbWrite]) {
    root.$queryRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
    root.$executeRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$executeRaw as (...a: never[]) => unknown)(...args)) as never);
    root.$queryRawUnsafe.mockImplementation(((...args: never[]) =>
      (h.prisma.$queryRawUnsafe as (...a: never[]) => unknown)(...args)) as never);
  }
  dbMock.dbRead.userCosmetic.findMany.mockImplementation(((args: never) =>
    h.prisma.userCosmetic.findMany(args)) as never);
  dbMock.dbRead.cosmetic.findUnique.mockImplementation(((args: never) =>
    h.prisma.cosmetic.findUnique(args)) as never);

  await h.pg.exec(`TRUNCATE "User", "EventTree", "Placement", "Cosmetic", "UserCosmetic"`);
  await h.pg.exec(`INSERT INTO "User" (id) VALUES (${PARTICIPANT}), (${BYSTANDER})`);
  await h.pg.query(
    `INSERT INTO "EventTree" (id, event, status, "imageId", "shippedAt") VALUES (1, $1, 'shipped', 501, $2)`,
    [EVENT, AFTER_START]
  );
  await h.pg.query(
    `INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", status, data, "createdAt")
     VALUES ('sticker', 'image', 501, $1, 'approved', $2, $3)`,
    [PARTICIPANT, JSON.stringify({ event: EVENT, treeId: 1 }), AFTER_START]
  );
  for (const [index, rung] of TREE_FARM_MILESTONES.entries())
    await cosmetic({ id: idOf(index), name: rung.cosmeticName });
});

describe('openReachedRungs', () => {
  it('opens nothing below the first threshold', async () => {
    expect(await openReachedRungs(FIRST.at - 1, AFTER_START)).toEqual([]);
    expect((await rungRow(idOf(0))).availableStart).toBeNull();
  });

  it('opens exactly the rungs reached, claimable until the claim end, with the participation check', async () => {
    expect(await openReachedRungs(SECOND.at, AFTER_START)).toEqual([idOf(0), idOf(1)]);
    const opened = await rungRow(idOf(0));
    expect(opened.availableStart).not.toBeNull();
    expect(opened.availableEnd).toEqual(TREE_FARM_CLAIM_END);
    expect(opened.availableQuery).toBe(participationAvailableQuery());
    expect(isCosmeticWindowOpen(opened)).toBe(true);
    expect((await rungRow(idOf(2))).availableStart).toBeNull();
  });

  // The brake: a rung closed by hand (availableEnd moved to the past) must stay closed.
  it('never reopens a rung closed by hand', async () => {
    await openReachedRungs(FIRST.at, AFTER_START);
    const closedAt = new Date(Date.now() - 60_000);
    await h.pg.query(`UPDATE "Cosmetic" SET "availableEnd" = $2 WHERE id = $1`, [
      idOf(0),
      closedAt,
    ]);

    expect(await openReachedRungs(THIRD.at, AFTER_START)).toEqual([idOf(1), idOf(2)]);
    expect((await rungRow(idOf(0))).availableEnd).toEqual(closedAt);
  });

  it('skips a rung whose name matches two cosmetics, and ignores other sources and events', async () => {
    await cosmetic({ id: 2000, name: FIRST.cosmeticName });
    await cosmetic({ id: 2001, name: SECOND.cosmeticName, source: 'Purchase' });
    await cosmetic({ id: 2002, name: SECOND.cosmeticName, event: 'some-other-event' });

    expect(await openReachedRungs(SECOND.at, AFTER_START)).toEqual([idOf(1)]);
    for (const id of [idOf(0), 2000, 2001, 2002])
      expect((await rungRow(id)).availableStart).toBeNull();
  });
});

describe('getMyTreeFarmMilestones', () => {
  it('says claimable only for an open rung and a participant, and claimed once owned', async () => {
    await openReachedRungs(FIRST.at, AFTER_START);
    await h.pg.query(`INSERT INTO "UserCosmetic" ("userId", "cosmeticId") VALUES ($1, $2)`, [
      BYSTANDER,
      idOf(0),
    ]);

    const mine = await getMyTreeFarmMilestones(PARTICIPANT);
    expect(mine[0]).toEqual({ id: FIRST.id, cosmeticId: idOf(0), claimed: false, claimable: true });
    expect(mine[1]).toEqual({
      id: SECOND.id,
      cosmeticId: idOf(1),
      claimed: false,
      claimable: false,
    });

    const theirs = await getMyTreeFarmMilestones(BYSTANDER);
    expect(theirs[0]).toEqual({
      id: FIRST.id,
      cosmeticId: idOf(0),
      claimed: true,
      claimable: false,
    });
  });

  // The claim runs the text stored on the cosmetic, not today's code: the page must answer the same.
  it("answers from the rung's stored query", async () => {
    await openReachedRungs(FIRST.at, AFTER_START);
    await h.pg.query(
      `UPDATE "Cosmetic" SET "availableQuery" = 'SELECT false AS available' WHERE id = $1`,
      [idOf(0)]
    );
    expect((await getMyTreeFarmMilestones(PARTICIPANT))[0].claimable).toBe(false);
  });
});

// The claim itself (user.claimCosmetic's check) on an opened rung, and the page agreeing with it.
describe('isCosmeticAvailable on an opened rung', () => {
  it('lets a participant claim and refuses a bystander', async () => {
    await openReachedRungs(FIRST.at, AFTER_START);
    expect(await isCosmeticAvailable(idOf(0), PARTICIPANT)).toBe(true);
    expect(await isCosmeticAvailable(idOf(0), BYSTANDER)).toBe(false);
    const [page] = await getMyTreeFarmMilestones(PARTICIPANT);
    expect(page.claimable).toBe(true);
  });

  // Every cosmetic's availableQuery goes through here: no row means not available, never a throw.
  it('refuses when the stored query returns no row', async () => {
    await expect(
      cosmeticQueryPasses('SELECT true AS available WHERE ${userId} < 0', PARTICIPANT)
    ).resolves.toBe(false);
  });
});
