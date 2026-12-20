import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { mostHungOrnamentsSql, showcasePicksSql } from '~/server/events/tree-farm/boards.service';
import {
  readPostEventCounts,
  RETIRED_ORNAMENT_USES,
  runTreeFarmPostEvent,
  type PostEventDeps,
} from '~/server/events/tree-farm/post-event.service';
import { SHOWCASE_SETTING } from '~/server/events/showcase-hat';
import {
  TREE_FARM_2026_ENDS_AT as ENDS_AT,
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_MILESTONE_KEY,
} from '~/shared/constants/treefarm2026.constants';

/**
 * The end-of-event job on a real Postgres: ornaments become 100-use stickers on every holding row,
 * the event-only nameplate leaves every holder, and the boards still read the retired ornaments.
 * revokeCosmeticsFromUsers is tested in its own file; here a stand-in deletes the same rows. Ids
 * invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TYPE "CosmeticType" AS ENUM ('Sticker', 'ContentDecoration', 'NamePlate');
  CREATE TABLE "Cosmetic" (
    id int PRIMARY KEY, type "CosmeticType" NOT NULL, source text NOT NULL DEFAULT 'Purchase',
    data jsonb NOT NULL DEFAULT '{}', name text
  );
  CREATE TABLE "UserCosmetic" (
    "userId" int NOT NULL, "cosmeticId" int NOT NULL, "claimKey" text NOT NULL DEFAULT 'claimed',
    remaining int, PRIMARY KEY ("userId", "cosmeticId", "claimKey")
  );
  CREATE TABLE "User" (id int PRIMARY KEY, settings jsonb NOT NULL DEFAULT '{}');
  CREATE TABLE "Placement" (
    id serial PRIMARY KEY, "placerId" int NOT NULL, status text NOT NULL, surface text NOT NULL,
    "targetType" text NOT NULL, data jsonb NOT NULL, "createdAt" timestamp NOT NULL
  );
`;

const ORNAMENT = 10;
const OTHER_ORNAMENT = 11;
const OTHER_EVENT = 30;
const PLAIN_STICKER = 40;
const DECORATION = 41;
const NAMEPLATE = 50;
const NAMEPLATE_STRING_FLAG = 51;
const KEPT_MILESTONE = 52;

const AFTER_END = new Date(ENDS_AT.getTime() + 60_000);

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

const revoke = vi.fn<PostEventDeps['revoke']>(async ({ userIds, cosmeticIds }) => {
  const revoked = await h.prisma.$executeRawUnsafe(
    `DELETE FROM "UserCosmetic" WHERE "userId" = ANY($1::int[]) AND "cosmeticId" = ANY($2::int[])`,
    userIds,
    cosmeticIds
  );
  return { revoked };
});
const refreshCaches = vi.fn<PostEventDeps['refreshCaches']>(async () => undefined);
const deps = (on = true): PostEventDeps => ({ isOn: async () => on, revoke, refreshCaches });

const cosmeticRow = async (id: number) =>
  (
    await h.pg.query<{ data: Record<string, unknown> }>(
      `SELECT data FROM "Cosmetic" WHERE id = $1`,
      [id]
    )
  ).rows[0].data;
const holdings = async (cosmeticId: number) =>
  (
    await h.pg.query<{ userId: number; claimKey: string; remaining: number | null }>(
      `SELECT "userId", "claimKey", remaining FROM "UserCosmetic" WHERE "cosmeticId" = $1
       ORDER BY "userId", "claimKey"`,
      [cosmeticId]
    )
  ).rows.map((r) => [r.userId, r.claimKey, r.remaining]);
const hold = (
  userId: number,
  cosmeticId: number,
  claimKey = 'claimed',
  remaining: number | null = null
) =>
  h.pg.query(
    `INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "claimKey", remaining) VALUES ($1, $2, $3, $4)`,
    [userId, cosmeticId, claimKey, remaining]
  );

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  for (const root of [dbMock.dbRead, dbMock.dbWrite]) {
    root.$queryRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
    root.$executeRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$executeRaw as (...a: never[]) => unknown)(...args)) as never);
    root.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) =>
      h.prisma.$transaction((tx) => fn(tx) as never)) as never);
  }
  revoke.mockClear();
  refreshCaches.mockClear();

  await h.pg.exec(`TRUNCATE "Cosmetic", "UserCosmetic", "User", "Placement"`);
  const cosmetic = (id: number, type: string, data: object, source = 'Purchase') =>
    h.pg.query(`INSERT INTO "Cosmetic" (id, type, source, data) VALUES ($1, $2, $3, $4)`, [
      id,
      type,
      source,
      JSON.stringify(data),
    ]);
  await cosmetic(ORNAMENT, 'Sticker', { event: EVENT, ornament: true, url: 'a' });
  await cosmetic(OTHER_ORNAMENT, 'Sticker', { event: EVENT, ornament: true, url: 'b' });
  await cosmetic(OTHER_EVENT, 'Sticker', { event: 'other', ornament: true });
  await cosmetic(PLAIN_STICKER, 'Sticker', { url: 'c' });
  await cosmetic(DECORATION, 'ContentDecoration', { event: EVENT, ornament: true });
  const milestone = { [TREE_FARM_2026_MILESTONE_KEY]: EVENT };
  await cosmetic(NAMEPLATE, 'NamePlate', { ...milestone, eventOnly: true }, 'Claim');
  await cosmetic(NAMEPLATE_STRING_FLAG, 'NamePlate', { ...milestone, eventOnly: 'true' }, 'Claim');
  await cosmetic(KEPT_MILESTONE, 'NamePlate', milestone, 'Claim');

  // Player 1 holds three copies of ORNAMENT; player 2 one with a count already on it.
  await hold(1, ORNAMENT, 'claimed');
  await hold(1, ORNAMENT, 'purchase-1');
  await hold(1, ORNAMENT, 'purchase-2');
  await hold(2, ORNAMENT, 'claimed', 3);
  await hold(2, OTHER_ORNAMENT);
  await hold(1, OTHER_EVENT);
  await hold(1, PLAIN_STICKER);
  await hold(1, DECORATION);
  await hold(1, NAMEPLATE);
  await hold(2, NAMEPLATE);
  await hold(1, NAMEPLATE_STRING_FLAG);
  await hold(1, KEPT_MILESTONE);
});

describe('runTreeFarmPostEvent', () => {
  it('sets 100 uses on every holding row of every ornament, one per copy', async () => {
    await runTreeFarmPostEvent({ now: AFTER_END, deps: deps() });

    expect(await holdings(ORNAMENT)).toEqual([
      [1, 'claimed', RETIRED_ORNAMENT_USES],
      [1, 'purchase-1', RETIRED_ORNAMENT_USES],
      [1, 'purchase-2', RETIRED_ORNAMENT_USES],
      [2, 'claimed', RETIRED_ORNAMENT_USES],
    ]);
    expect(await holdings(OTHER_ORNAMENT)).toEqual([[2, 'claimed', RETIRED_ORNAMENT_USES]]);
    expect(await cosmeticRow(ORNAMENT)).toEqual({
      event: EVENT,
      url: 'a',
      ornamentRetired: true,
      uses: RETIRED_ORNAMENT_USES,
    });
    // RETURNING and SELECT DISTINCT promise no order.
    expect(refreshCaches).toHaveBeenCalledTimes(1);
    const [ids, users] = refreshCaches.mock.calls[0] as [number[], number[]];
    expect([[...ids].sort(), [...users].sort()]).toEqual([
      [ORNAMENT, OTHER_ORNAMENT].sort(),
      [1, 2],
    ]);
  });

  it('leaves another event, a plain sticker and a non-sticker alone', async () => {
    await runTreeFarmPostEvent({ now: AFTER_END, deps: deps() });

    expect(await cosmeticRow(OTHER_EVENT)).toEqual({ event: 'other', ornament: true });
    expect(await cosmeticRow(DECORATION)).toEqual({ event: EVENT, ornament: true });
    for (const id of [OTHER_EVENT, PLAIN_STICKER, DECORATION])
      expect(await holdings(id)).toEqual([[1, 'claimed', null]]);
  });

  it('on a later run fills only a NULL row, never refilling spent uses', async () => {
    await runTreeFarmPostEvent({ now: AFTER_END, deps: deps() });
    await h.pg.query(
      `UPDATE "UserCosmetic" SET remaining = 40 WHERE "userId" = 2 AND "cosmeticId" = $1`,
      [ORNAMENT]
    );
    await hold(3, ORNAMENT); // a late claim, granted unlimited

    const second = await runTreeFarmPostEvent({ now: AFTER_END, deps: deps() });

    expect(second).toMatchObject({ ornaments: { flipped: [], holders: 1 } });
    expect(await holdings(ORNAMENT)).toEqual([
      [1, 'claimed', RETIRED_ORNAMENT_USES],
      [1, 'purchase-1', RETIRED_ORNAMENT_USES],
      [1, 'purchase-2', RETIRED_ORNAMENT_USES],
      [2, 'claimed', 40],
      [3, 'claimed', RETIRED_ORNAMENT_USES],
    ]);
  });

  it('removes only the boolean eventOnly milestone cosmetic, from every holder', async () => {
    await runTreeFarmPostEvent({ now: AFTER_END, deps: deps() });

    expect(revoke).toHaveBeenCalledTimes(1);
    const [{ userIds, cosmeticIds }] = revoke.mock.calls[0] as [
      { userIds: number[]; cosmeticIds: number[] }
    ];
    expect({ userIds: [...userIds].sort(), cosmeticIds }).toEqual({
      userIds: [1, 2],
      cosmeticIds: [NAMEPLATE],
    });
    expect(await holdings(NAMEPLATE)).toEqual([]);
    expect(await holdings(NAMEPLATE_STRING_FLAG)).toEqual([[1, 'claimed', null]]);
    expect(await holdings(KEPT_MILESTONE)).toEqual([[1, 'claimed', null]]);
  });

  it('ends with every end-check count at 0', async () => {
    await runTreeFarmPostEvent({ now: AFTER_END, deps: deps() });
    expect(await readPostEventCounts()).toEqual({
      liveOrnaments: 0,
      liveHoldings: 0,
      unfilledRetired: 0,
      nameplates: [NAMEPLATE],
      nameplateHoldings: 0,
    });
  });

  it('fails the run when a nameplate is left behind', async () => {
    const noRevoke = { ...deps(), revoke: async () => ({ revoked: 0 }) };
    await expect(runTreeFarmPostEvent({ now: AFTER_END, deps: noRevoke })).rejects.toThrow(
      /"nameplateHoldings":2/
    );
  });

  // A grant can land between the fill and the end check; the run fails and the next one fills it.
  it.each([
    ['an unlimited copy of a retired ornament', () => hold(4, ORNAMENT), /"unfilledRetired":1/],
    [
      'a new live ornament',
      () =>
        h.pg.query(`INSERT INTO "Cosmetic" (id, type, data) VALUES (12, 'Sticker', $1)`, [
          JSON.stringify({ event: EVENT, ornament: true }),
        ]),
      /"liveOrnaments":1/,
    ],
  ])('fails the run when %s appears before the end check', async (_, race, left) => {
    const racing = { ...deps(), refreshCaches: async () => void (await race()) };
    await expect(runTreeFarmPostEvent({ now: AFTER_END, deps: racing })).rejects.toThrow(left);
  });

  it.each([
    ['before ENDS_AT', new Date(ENDS_AT.getTime() - 1), true, 'early'],
    ['with its switch off', AFTER_END, false, 'off'],
  ])('writes nothing %s', async (_, now, on, skipped) => {
    expect(await runTreeFarmPostEvent({ now, deps: deps(on) })).toEqual({ skipped });
    expect(await holdings(ORNAMENT)).toContainEqual([1, 'claimed', null]);
    expect(await cosmeticRow(ORNAMENT)).toMatchObject({ ornament: true });
    expect(revoke).not.toHaveBeenCalled();
  });

  it('dry run reports the counts the card quotes and writes nothing', async () => {
    expect(await runTreeFarmPostEvent({ dryRun: true, deps: deps() })).toEqual({
      dryRun: true,
      counts: {
        liveOrnaments: 2,
        liveHoldings: 5,
        unfilledRetired: 0,
        nameplates: [NAMEPLATE],
        nameplateHoldings: 2,
      },
    });
    expect(await holdings(NAMEPLATE)).toHaveLength(2);
    expect(await cosmeticRow(ORNAMENT)).toMatchObject({ ornament: true });
  });
});

// The boards refresh until claims close, a week past ENDS_AT: a retired ornament must still show.
describe('board readers after the run', () => {
  beforeEach(async () => {
    await h.pg.query(`INSERT INTO "User" (id, settings) VALUES (1, $1)`, [
      JSON.stringify({ [SHOWCASE_SETTING]: { [EVENT]: ORNAMENT } }),
    ]);
    await h.pg.query(
      `INSERT INTO "Placement" ("placerId", status, surface, "targetType", data, "createdAt")
       VALUES (1, 'approved', 'sticker', 'image', $1, now())`,
      [JSON.stringify({ event: EVENT, cosmeticId: ORNAMENT })]
    );
    await runTreeFarmPostEvent({ now: AFTER_END, deps: deps() });
  });

  it('keeps a retired ornament as the showcase pick', async () => {
    const rows = await h.prisma.$queryRaw<{ userId: number; cosmeticId: number }[]>(
      showcasePicksSql([1])
    );
    expect(rows.map((r) => [r.userId, r.cosmeticId])).toEqual([[1, ORNAMENT]]);
  });

  it('keeps a retired ornament as the most hung', async () => {
    const rows = await h.prisma.$queryRaw<{ userId: number; cosmeticId: number }[]>(
      mostHungOrnamentsSql([1])
    );
    expect(rows.map((r) => [r.userId, r.cosmeticId])).toEqual([[1, ORNAMENT]]);
  });
});
