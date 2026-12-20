import { TREE_FARM_CLAIM_END } from '~/shared/constants/treefarm2026.constants';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { NsfwLevel } from '~/server/common/enums';
import {
  boardKeys,
  getMyTreeFarmRanks,
  getTreeFarmLeaderboard,
  getOwnedOrnaments,
  getShowcaseOrnaments,
  getTreeFarmGoal,
  getTreeFarmRoster,
  MILESTONE_TARGETS_KEY,
  getMyTreeFarmRosterOptIn,
  setTreeFarmRosterOptIn,
  refreshTreeFarmBoards,
  TREE_FARM_MILESTONES,
} from '~/server/events/tree-farm/boards.service';
import { SHOWCASE_OFF, SHOWCASE_SETTING } from '~/server/events/showcase-hat';
import { CosmeticFlag } from '~/shared/constants/cosmetic-flags.constants';
import {
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_MILESTONE_KEY,
  TREE_FARM_2026_PREVIEW_FROM as PREVIEW_FROM,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';
import { UserFlag } from '~/shared/constants/user-flags.constants';

/**
 * The tree-farm-boards job end to end: Postgres on PGlite, and an in-memory sorted-set Redis at the
 * process boundary. The gates decide whether a milestone rung opens, and an opened rung grants for
 * good, so a rung that opens while the event is only on for testers is the costly failure. Ids are
 * invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "User" (
    id int PRIMARY KEY, "createdAt" timestamp(3) NOT NULL DEFAULT '2020-01-01', "bannedAt" timestamp(3),
    "deletedAt" timestamp(3), flags int NOT NULL DEFAULT 0, meta jsonb NOT NULL DEFAULT '{}',
    muted boolean NOT NULL DEFAULT false, "excludeFromLeaderboards" boolean NOT NULL DEFAULT false,
    "isModerator" boolean, settings jsonb NOT NULL DEFAULT '{}', "showNsfw" boolean NOT NULL DEFAULT false,
    "blurNsfw" boolean NOT NULL DEFAULT true, "autoplayGifs" boolean
  );
  CREATE TABLE "EventTree" (
    id int PRIMARY KEY, event text NOT NULL, status text NOT NULL, "imageId" int, "postId" int,
    "shippedAt" timestamp(3)
  );
  CREATE TABLE "Post" (id int PRIMARY KEY, "publishedAt" timestamp(3));
  CREATE TABLE "Placement" (
    id serial PRIMARY KEY, surface text NOT NULL, "targetType" text NOT NULL, "targetId" int NOT NULL,
    "placerId" int NOT NULL, status text NOT NULL, data jsonb NOT NULL, "createdAt" timestamp(3) NOT NULL
  );
  CREATE TYPE "CosmeticType" AS ENUM ('Badge', 'Sticker');
  CREATE TABLE "Cosmetic" (
    id int PRIMARY KEY, name text NOT NULL, type "CosmeticType" NOT NULL DEFAULT 'Badge',
    source text NOT NULL, data jsonb NOT NULL DEFAULT '{}',
    "availableStart" timestamp(3), "availableEnd" timestamp(3), "availableQuery" text
  );
  CREATE TABLE "UserCosmetic" (
    "userId" int NOT NULL, "cosmeticId" int NOT NULL, "claimKey" text NOT NULL DEFAULT 'claimed',
    "obtainedAt" timestamp(3) NOT NULL DEFAULT now(),
    PRIMARY KEY ("userId", "cosmeticId", "claimKey")
  );
  CREATE TABLE "KeyValue" (key text PRIMARY KEY, value jsonb NOT NULL);
`;

const DAY_MS = 24 * 60 * 60 * 1000;
const AFTER_START = new Date(START.getTime() + 60 * 60 * 1000);
const [FIRST] = TREE_FARM_MILESTONES;
// The first rung's built-in target; no KeyValue row is written here.
const FIRST_AT = 50;
const FIRST_RUNG_ID = 1000;
const TREE_IMAGE = 501;
// Ornament counts 3, 3, 1: dense ranks 1, 1, 2 on the boards and the roster.
const ORNAMENTS = { 1: 3, 2: 3, 3: 1 } as const;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

/** Sorted sets and strings, the commands the boards use; RENAME of a missing key throws, as Redis does. */
function installFakeBoardRedis() {
  const zsets = new Map<string, Map<string, number>>();
  const strings = new Map<string, string>();
  const r = redisMock.redis;
  const del = (keys: string | string[]) => {
    for (const key of [keys].flat()) {
      zsets.delete(key);
      strings.delete(key);
    }
    return 1;
  };
  const rename = (from: string, to: string) => {
    const zset = zsets.get(from);
    if (!zset) throw new Error('ERR no such key');
    zsets.delete(from);
    zsets.set(to, zset);
  };
  const sorted = (key: string) =>
    [...(zsets.get(key) ?? new Map<string, number>())]
      .map(([value, score]) => ({ value, score }))
      .sort((a, b) => b.score - a.score || b.value.localeCompare(a.value));

  r.del.mockImplementation(async (keys: string | string[]) => del(keys));
  r.expire.mockImplementation(async () => 1);
  r.set.mockImplementation(async (key: string, value: string) => {
    strings.set(key, value);
    return 'OK';
  });
  r.get.mockImplementation(async (key: string) => strings.get(key) ?? null);
  // fetchThroughCache: its refill lock and its entries.
  const packed = new Map<string, unknown>();
  r.setNxKeepTtlWithEx.mockImplementation(async () => true);
  r.packed.get.mockImplementation(async (key: string) => packed.get(key) ?? null);
  r.packed.set.mockImplementation(async (key: string, value: unknown) => {
    packed.set(key, value);
    return 'OK';
  });
  r.zAdd.mockImplementation(async (key: string, members: { score: number; value: string }[]) => {
    const zset = zsets.get(key) ?? new Map<string, number>();
    for (const { score, value } of members) zset.set(value, score);
    zsets.set(key, zset);
    return members.length;
  });
  r.multi.mockImplementation(() => {
    const queued: Array<() => unknown> = [];
    const chain = {
      rename: (from: string, to: string) => (queued.push(() => rename(from, to)), chain),
      expire: () => chain,
      del: (key: string) => (queued.push(() => del(key)), chain),
      exec: async () => queued.map((op) => op()),
    };
    return chain;
  });
  // Score bounds as Redis takes them: `(` makes one exclusive, and `+inf` is unbounded.
  const bound = (value: string | number) =>
    value === '+inf' ? Infinity : Number(String(value).replace('(', ''));
  const withinMin = (score: number, min: string | number) =>
    String(min).startsWith('(') ? score > bound(min) : score >= bound(min);
  // By rank, Redis counts a negative stop from the end: -1 is the last member. By score with REV,
  // the bounds come max first.
  r.zRangeWithScores.mockImplementation(
    async (key: string, start: number | string, stop: number | string, opts?: { BY?: string }) => {
      if (opts?.BY === 'SCORE')
        return sorted(key).filter(
          (entry) => entry.score <= bound(start) && withinMin(entry.score, stop)
        );
      const [from, to] = [Number(start), Number(stop)];
      return sorted(key).slice(from, to < 0 ? sorted(key).length + to + 1 : to + 1);
    }
  );
  r.zRem.mockImplementation(async (key: string, value: string) =>
    zsets.get(key)?.delete(value) ? 1 : 0
  );
  r.zCard.mockImplementation(async (key: string) => zsets.get(key)?.size ?? 0);
  r.zmScore.mockImplementation(async (key: string, members: string[]) =>
    members.map((m) => zsets.get(key)?.get(m) ?? null)
  );
  r.zScore.mockImplementation(
    async (key: string, value: string) => zsets.get(key)?.get(value) ?? null
  );
  // A min to `+inf`.
  r.zCount.mockImplementation(
    async (key: string, min: string) =>
      sorted(key).filter((entry) => withinMin(entry.score, min)).length
  );
  return { zsets };
}

let fake: ReturnType<typeof installFakeBoardRedis>;

const gates = (launched: boolean, machineryOn = true) => ({
  machineryOn: vi.fn(async () => machineryOn),
  launched: vi.fn(async () => launched),
});

const firstRungStart = async () =>
  (
    await h.pg.query<{ availableStart: Date | null }>(
      `SELECT "availableStart" FROM "Cosmetic" WHERE id = $1`,
      [FIRST_RUNG_ID]
    )
  ).rows[0].availableStart;

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  // The job runs at AFTER_START and stamps rungs with Postgres now(), which follows the faked
  // Date: frozen there, the two clocks agree whatever the real time is.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(AFTER_START);
  // The board read's user lookup is not served by this schema; its failure (which the read
  // survives) drops the harness connection.
  await h.recover();
  for (const root of [dbMock.dbRead, dbMock.dbWrite]) {
    root.$queryRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
    root.$executeRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$executeRaw as (...a: never[]) => unknown)(...args)) as never);
    root.$queryRawUnsafe.mockImplementation(((...args: never[]) =>
      (h.prisma.$queryRawUnsafe as (...a: never[]) => unknown)(...args)) as never);
    root.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) =>
      h.prisma.$transaction((tx) => fn(tx) as never)) as never);
  }
  fake = installFakeBoardRedis();

  await h.pg.exec(`TRUNCATE "User", "EventTree", "Post", "Placement", "Cosmetic", "UserCosmetic"`);
  // Opted in to the boards; a test that needs someone out sets their settings back to '{}'.
  await h.pg.exec(
    `INSERT INTO "User" (id, settings) SELECT g, '{"eventRosterOptIn": {"${EVENT}": true}}' FROM generate_series(1, 3) g`
  );
  // One decorated tree, plus enough other shipped trees to reach the first rung.
  await h.pg.query(
    `INSERT INTO "EventTree" (id, event, status, "imageId", "postId", "shippedAt")
     SELECT g, $1, 'shipped', CASE WHEN g = 1 THEN ${TREE_IMAGE} END, g, $2 FROM generate_series(1, $3) g`,
    [EVENT, AFTER_START, FIRST_AT]
  );
  await h.pg.query(
    `INSERT INTO "Post" (id, "publishedAt") SELECT g, $1 FROM generate_series(1, $2) g`,
    [AFTER_START, FIRST_AT]
  );
  for (const [userId, count] of Object.entries(ORNAMENTS))
    for (let i = 0; i < count; i++)
      await h.pg.query(
        `INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", status, data, "createdAt")
         VALUES ('sticker', 'image', ${TREE_IMAGE}, $1, 'approved', $2, $3)`,
        [Number(userId), JSON.stringify({ event: EVENT, treeId: 1 }), AFTER_START]
      );
  await h.pg.query(`INSERT INTO "Cosmetic" (id, name, source, data) VALUES ($1, $2, 'Claim', $3)`, [
    FIRST_RUNG_ID,
    FIRST.cosmeticName,
    JSON.stringify({ [TREE_FARM_2026_MILESTONE_KEY]: EVENT }),
  ]);
});

/**
 * Both boards as `viewerId` reads them (null: signed out): [rank, count] per row. Reconnects after each read, whose
 * user lookup can drop the harness connection.
 */
const boardCounts = async (viewerId: number | null = 1) => {
  const read = async (board: 'ornaments' | 'trees') => {
    const { rows } = await getTreeFarmLeaderboard({ board, viewerId: viewerId ?? undefined });
    await h.recover();
    return rows.map((r) => [r.rank, r.count]);
  };
  return { ornaments: await read('ornaments'), trees: await read('trees') };
};
// Everyone's ornaments hang on the one shipped tree.
const WRITTEN = {
  ornaments: [
    [1, 3],
    [1, 3],
    [2, 1],
  ],
  trees: [
    [1, 1],
    [1, 1],
    [1, 1],
  ],
};

describe('refreshTreeFarmBoards gates', () => {
  it('does nothing outside the window, without asking the flags', async () => {
    for (const now of [new Date(PREVIEW_FROM.getTime() - 1), TREE_FARM_CLAIM_END]) {
      const g = gates(true);
      expect(await refreshTreeFarmBoards(now, g)).toEqual({ skipped: 'outside window' });
      expect(g.machineryOn).not.toHaveBeenCalled();
    }
    expect(fake.zsets.size).toBe(0);
  });

  // The preview counts tester play so testers see the board and goal move; the
  // preview reset zeroes them by unpublishing the trees and taking the ornaments down.
  describe('in the preview, before the start', () => {
    const PREVIEW = new Date(PREVIEW_FROM.getTime() + DAY_MS);
    beforeEach(async () => {
      // The board reads take the clock: after the start they read preview writes as empty.
      vi.setSystemTime(PREVIEW);
      await h.pg.query(`UPDATE "EventTree" SET "shippedAt" = $1`, [PREVIEW]);
      await h.pg.query(`UPDATE "Post" SET "publishedAt" = $1`, [PREVIEW]);
      await h.pg.query(`UPDATE "Placement" SET "createdAt" = $1`, [PREVIEW]);
    });

    it('counts preview hangs and ships on the board and the goal', async () => {
      const result = await refreshTreeFarmBoards(PREVIEW, gates(false));
      expect(result).toMatchObject({ treesShipped: FIRST_AT, players: 3 });
      expect(await boardCounts()).toEqual(WRITTEN);
    });

    it('opens no rung on a preview count, even with the flag public', async () => {
      const result = await refreshTreeFarmBoards(PREVIEW, gates(true));
      expect(result).toMatchObject({ treesShipped: FIRST_AT, opened: [] });
      expect(await firstRungStart()).toBeNull();
    });

    it('goes to zero once the preview reset unpublishes the trees and takes the ornaments down', async () => {
      await h.pg.query(`UPDATE "Post" SET "publishedAt" = NULL`);
      await h.pg.query(`UPDATE "Placement" SET status = 'removed'`);
      const result = await refreshTreeFarmBoards(PREVIEW, gates(false));
      expect(result).toMatchObject({ treesShipped: 0, players: 0 });
    });

    it('counts from the start once it passes, leaving preview play out', async () => {
      const result = await refreshTreeFarmBoards(AFTER_START, gates(false));
      expect(result).toMatchObject({ treesShipped: 0, players: 0 });
    });

    // Tester names never show on the public board at launch, even before
    // the job's first run after the start rewrites the boards.
    it('reads what the preview wrote as empty once the start passes', async () => {
      await refreshTreeFarmBoards(PREVIEW, gates(false));
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(PREVIEW);
        expect(await boardCounts()).toEqual(WRITTEN);
        vi.setSystemTime(AFTER_START);
        expect(await boardCounts()).toEqual({ ornaments: [], trees: [] });
        expect(await getMyTreeFarmRanks(1)).toEqual({
          ornaments: { rank: null, count: 0 },
          trees: { rank: null, count: 0 },
        });
        expect((await getTreeFarmRoster({ sort: 'ornaments', viewerId: 1 })).items).toEqual([]);
        expect((await getTreeFarmGoal()).treesShipped).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('writes nothing while the machinery flag is off', async () => {
    const g = gates(true, false);
    expect(await refreshTreeFarmBoards(AFTER_START, g)).toEqual({ skipped: 'machinery off' });
    expect(fake.zsets.size).toBe(0);
    expect(await firstRungStart()).toBeNull();
  });

  it('gives the goal the pace over the trailing hours, leaving older ships out', async () => {
    const HOUR = 60 * 60 * 1000;
    const now = new Date(START.getTime() + 6 * HOUR);
    // 30 of the 50 shipped inside the 3 h before the run; 20 shipped 5 h before it.
    await h.pg.query(`UPDATE "EventTree" SET "shippedAt" = $1 WHERE id > 20`, [
      new Date(now.getTime() - 2 * HOUR),
    ]);
    await refreshTreeFarmBoards(now, gates(false));
    expect((await getTreeFarmGoal()).pace).toEqual({ trees: 30, hours: 3, asOf: now });
  });

  it('reads a goal record written before the pace existed as no pace', async () => {
    await redisMock.redis.set(
      boardKeys().goal,
      JSON.stringify({ treesShipped: 50, updatedAt: AFTER_START.toISOString() })
    );
    const goal = await getTreeFarmGoal();
    expect(goal.treesShipped).toBe(50);
    expect(goal.pace).toBeNull();
  });

  it('measures the pace over only the time since the start, in the first hours', async () => {
    // All 50 shipped in the first 90 minutes: 50 over 1.5 h, not over a 3 h window.
    const now = new Date(START.getTime() + 90 * 60 * 1000);
    await refreshTreeFarmBoards(now, gates(false));
    expect((await getTreeFarmGoal()).pace).toEqual({ trees: 50, hours: 1.5, asOf: now });
  });

  // The flag on for testers only: boards fill, but a reached rung must stay closed.
  it('writes the boards but opens no rung until the event flag is public', async () => {
    const result = await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect(result).toMatchObject({ treesShipped: FIRST_AT, players: 3, opened: [] });
    expect(await firstRungStart()).toBeNull();
    expect(await boardCounts()).toEqual(WRITTEN);
  });

  // Live viewers only backstop-poll the goal, so the push is how they see the rung become claimable
  // within seconds.
  it('opens a reached rung once the flag is public, and only once, telling live viewers', async () => {
    const send = vi.fn();
    const first = await refreshTreeFarmBoards(AFTER_START, gates(true), send);
    expect(first).toMatchObject({ opened: [FIRST_RUNG_ID] });
    expect(await firstRungStart()).not.toBeNull();
    expect(await refreshTreeFarmBoards(AFTER_START, gates(true), send)).toMatchObject({
      opened: [],
    });
    expect(send.mock.calls).toEqual([[first.treesShipped, true, []]]);
  });

  // Live viewers only backstop-poll the goal: without this push a paced target stays off screen until
  // that poll.
  it('tells live viewers when it paces the next target with no rung opening', async () => {
    await h.pg.query(`UPDATE "Cosmetic" SET "availableStart" = now() WHERE id = $1`, [
      FIRST_RUNG_ID,
    ]);
    await h.pg.query(
      `INSERT INTO "Cosmetic" (id, name, source, data) VALUES ($1, $2, 'Claim', $3)`,
      [
        FIRST_RUNG_ID + 1,
        TREE_FARM_MILESTONES[1].cosmeticName,
        JSON.stringify({ [TREE_FARM_2026_MILESTONE_KEY]: EVENT }),
      ]
    );
    const send = vi.fn();
    try {
      const result = await refreshTreeFarmBoards(AFTER_START, gates(true), send);
      expect(result).toMatchObject({ opened: [] });
      const targets = await h.pg.query<{ value: Record<string, number> }>(
        `SELECT value FROM "KeyValue" WHERE key = $1`,
        [MILESTONE_TARGETS_KEY]
      );
      expect(targets.rows[0]?.value[TREE_FARM_MILESTONES[1].id]).toBeGreaterThan(FIRST_AT);
      expect(send.mock.calls).toEqual([[result.treesShipped, true, []]]);
    } finally {
      await h.pg.query(`DELETE FROM "KeyValue" WHERE key = $1`, [MILESTONE_TARGETS_KEY]);
    }
  });

  // The push makes live viewers re-read the goal, which reads the rungs through a short cache.
  it('shows the rung open to the re-read the push asks for, though the goal was cached before', async () => {
    const reached = async () => (await getTreeFarmGoal()).milestones[0]?.reached;
    expect(await reached()).toBe(false);
    await refreshTreeFarmBoards(AFTER_START, gates(true), vi.fn());
    expect(await reached()).toBe(true);
  });
});

describe('board reads', () => {
  it('gives equal counts the same rank and skips past them', async () => {
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect(await getMyTreeFarmRanks(3)).toEqual({
      ornaments: { rank: 3, count: 1 },
      trees: { rank: 1, count: 1 },
    });
    expect((await getMyTreeFarmRanks(1)).ornaments).toEqual({ rank: 1, count: 3 });
  });

  // A moderator's sticker rating that keeps an ornament off its tree keeps it off the board too.
  it('leaves a kept-off ornament off the board', async () => {
    const [RATED, UNRATED] = [77, 78];
    await h.pg.query(
      `UPDATE "Placement" SET data = data || jsonb_build_object('cosmeticId', $1::int) WHERE "placerId" = 3`,
      [RATED]
    );
    await h.pg.query(
      `UPDATE "Placement" SET data = data || jsonb_build_object('cosmeticId', $1::int) WHERE "placerId" = 1`,
      [UNRATED]
    );
    const cosmetic = (id: number, flags: number) => ({
      id,
      name: `c${id}`,
      type: 'ProfileDecoration',
      data: {},
      source: 'Event',
      flags,
    });
    dbMock.dbRead.cosmetic.findMany.mockResolvedValue([
      cosmetic(RATED, CosmeticFlag.SfwPlacementsOnly),
      cosmetic(UNRATED, 0),
    ] as never);
    dbMock.dbRead.image.findMany.mockResolvedValue([
      { id: TREE_IMAGE, nsfwLevel: NsfwLevel.R },
    ] as never);

    await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect(await boardCounts()).toEqual({
      ornaments: [
        [1, 3],
        [1, 3],
      ],
      trees: [
        [1, 1],
        [1, 1],
      ],
    });
  });

  it('empties the live board when nobody counts any more', async () => {
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    await h.pg.exec(`DELETE FROM "Placement"`);
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect((await getTreeFarmLeaderboard({ board: 'ornaments', viewerId: 1 })).rows).toEqual([]);
    expect((await getMyTreeFarmRanks(1)).ornaments).toEqual({ rank: null, count: 0 });
  });

  it('reports degraded and returns an empty board when Redis fails', async () => {
    redisMock.redis.zRangeWithScores.mockRejectedValue(new Error('redis down'));
    const onDegraded = vi.fn();
    expect(
      (await getTreeFarmLeaderboard({ board: 'ornaments', viewerId: 1, onDegraded })).rows
    ).toEqual([]);
    expect(onDegraded).toHaveBeenCalled();
  });
});

// The competitive boards are opt-in and hidden (docs/features/holiday-tree-farm.md, opt-in). Only
// opted-in players are listed, and only an opted-in viewer sees them; the goal still counts everyone.
describe('the top-10 boards are opt-in', () => {
  const NOBODY = { ornaments: [], trees: [] };

  it('shows no rows to a signed-out viewer or one who has not opted in', async () => {
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    await h.pg.exec(`UPDATE "User" SET settings = '{}' WHERE id = 3`);
    expect(await boardCounts(null)).toEqual(NOBODY);
    expect(await boardCounts(3)).toEqual(NOBODY);
    // The control: an opted-in viewer at the same moment sees the board.
    expect((await boardCounts(1)).ornaments).toEqual([
      [1, 3],
      [1, 3],
    ]);
  });

  it('leaves a player who has not opted in off the boards, and still counts the goal', async () => {
    await h.pg.exec(`UPDATE "User" SET settings = '{}' WHERE id = 2`);
    const result = await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect(result).toMatchObject({ treesShipped: FIRST_AT, players: 3 });
    const { ornaments, trees } = boardKeys();
    expect(
      [ornaments, trees].map((key) => [...(fake.zsets.get(key)?.keys() ?? [])].sort())
    ).toEqual([
      ['1', '3'],
      ['1', '3'],
    ]);
  });

  // A job run that read before the opt-out, or a lagging replica, can still hold them.
  it('leaves off a player whose opt-out the boards have not caught up with', async () => {
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    await h.pg.exec(`UPDATE "User" SET settings = '{}' WHERE id = 2`);
    expect(await boardCounts(1)).toEqual({
      ornaments: [
        [1, 3],
        [2, 1],
      ],
      trees: [
        [1, 1],
        [1, 1],
      ],
    });
  });

  it('lists nobody when the opt-in read fails', async () => {
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    dbMock.dbWrite.$queryRaw.mockRejectedValueOnce(new Error('primary down') as never);
    const onDegraded = vi.fn();
    expect(
      (await getTreeFarmLeaderboard({ board: 'ornaments', viewerId: 1, onDegraded })).rows
    ).toEqual([]);
    expect(onDegraded).toHaveBeenCalled();
  });

  it('gives a viewer who has not opted in no rank', async () => {
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    await h.pg.exec(`UPDATE "User" SET settings = '{}' WHERE id = 3`);
    const none = { rank: null, count: 0 };
    expect(await getMyTreeFarmRanks(3)).toEqual({ ornaments: none, trees: none });
    expect((await getMyTreeFarmRanks(1)).ornaments).toEqual({ rank: 1, count: 3 });
  });

  it('takes a player off the boards at once when they opt out', async () => {
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    const { ornaments, trees } = boardKeys();
    const onBoards = () => [ornaments, trees].map((key) => fake.zsets.get(key)?.has('2') ?? false);
    expect(onBoards()).toEqual([true, true]);
    await setTreeFarmRosterOptIn(2, false);
    expect(onBoards()).toEqual([false, false]);
  });
});

describe('the roster', () => {
  const [O1, O2, RATED, O4] = [91, 92, 93, 94];
  const ornament = (id: number) => ({
    id,
    name: `o${id}`,
    type: 'Sticker',
    data: { event: EVENT, ornament: true, url: `o${id}.png` },
    source: 'Event',
    flags: id === RATED ? CosmeticFlag.SfwPlacementsOnly : 0,
  });
  const optIn = (...ids: number[]) =>
    h.pg.exec(
      `UPDATE "User" SET settings = '{"eventRosterOptIn": {"${EVENT}": true}}' WHERE id IN (${ids})`
    );
  // One sort at a time, reconnecting after each: the roster read's user lookup can drop the harness
  // connection (see above).
  const listed = async () => {
    const ids: number[][] = [];
    for (const sort of ['owned', 'ornaments', 'trees'] as const) {
      ids.push((await roster(sort)).items.map((i) => i.userId));
      await h.recover();
    }
    return ids;
  };
  const roster = async (
    sort: 'owned' | 'ornaments' | 'trees',
    cursor?: number,
    limit?: number,
    viewerId: number | null = 1
  ) => {
    const page = await getTreeFarmRoster({ sort, cursor, limit, viewerId: viewerId ?? undefined });
    return {
      ...page,
      items: page.items.map(({ rank, userId, owned, ornaments, trees }) => ({
        rank,
        userId,
        stats: [owned, ornaments, trees],
      })),
    };
  };

  beforeEach(async () => {
    for (const id of [O1, O2, RATED, O4])
      await h.pg.query(
        `INSERT INTO "Cosmetic" (id, name, type, source, data) VALUES ($1, $2, 'Sticker', 'Event', $3)`,
        [id, `o${id}`, JSON.stringify(ornament(id).data)]
      );
    // User 1 holds O2 twice (two claim keys): one ornament. A rated one is never counted or shown.
    await h.pg.exec(`
      INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "claimKey", "obtainedAt") VALUES
        (1, ${O1}, 'claimed', '2026-12-10'), (1, ${O2}, 'claimed', '2026-12-11'),
        (1, ${O2}, 'box', '2026-12-12'),
        (2, ${O4}, 'claimed', '2026-12-10'), (2, ${O1}, 'claimed', '2026-12-11'),
        (2, ${O2}, 'claimed', '2026-12-12'), (2, ${RATED}, 'claimed', '2026-12-13')
    `);
    dbMock.dbRead.cosmetic.findMany.mockResolvedValue([O1, O2, RATED, O4].map(ornament) as never);
    dbMock.dbRead.cosmeticShopItem.findMany.mockResolvedValue([] as never);
    await optIn(1, 2, 3);
    await refreshTreeFarmBoards(AFTER_START, gates(false));
  });

  it('sorts by ornaments owned, with every count', async () => {
    const page = await roster('owned');
    expect(page.items.map((i) => [i.rank, i.userId, i.stats])).toEqual([
      [1, 2, [3, 3, 1]],
      [2, 1, [2, 3, 1]],
      [3, 3, [0, 1, 1]],
    ]);
    expect([page.total, page.nextCursor]).toEqual([3, null]);
  });

  // Alone: inside the roster read, the user lookup this schema cannot serve drops the shared
  // harness connection under the shelf query, at random.
  it("lists each player's ornaments oldest first, without a rated one", async () => {
    const shelves = await getOwnedOrnaments([1, 2, 3]);
    expect([1, 2, 3].map((id) => shelves.get(id)?.map((o) => o.cosmeticId))).toEqual([
      [O1, O2],
      [O4, O1, O2],
      undefined,
    ]);
  });

  // The boards refresh until claims close, a week past the end-of-event job that retires ornaments.
  it('still counts and shelves ornaments the end-of-event job retired', async () => {
    const retired = (id: number) => ({
      ...ornament(id),
      data: { event: EVENT, ornamentRetired: true, uses: 100, url: `o${id}.png` },
    });
    await h.pg.query(
      `UPDATE "Cosmetic" SET data = (data - 'ornament') || '{"ornamentRetired": true, "uses": 100}'`
    );
    dbMock.dbRead.cosmetic.findMany.mockResolvedValue([O1, O2, RATED, O4].map(retired) as never);
    await refreshTreeFarmBoards(AFTER_START, gates(false));

    expect((await roster('owned')).items.map((i) => [i.userId, i.stats[0]])).toEqual([
      [2, 3],
      [1, 2],
      [3, 0],
    ]);
    await h.recover();
    const shelves = await getOwnedOrnaments([1, 2]);
    expect([1, 2].map((id) => shelves.get(id)?.map((o) => o.cosmeticId))).toEqual([
      [O1, O2],
      [O4, O1, O2],
    ]);
  });

  it('sorts by ornaments placed, counting a player who owns none as 0', async () => {
    expect((await roster('ornaments')).items.map((i) => [i.rank, i.userId, i.stats])).toEqual([
      [1, 2, [3, 3, 1]],
      [1, 1, [2, 3, 1]],
      [2, 3, [0, 1, 1]],
    ]);
  });

  it('ranks a page that starts inside a tie with no gap after it', async () => {
    const page = await roster('ornaments', 1, 2);
    expect(page.items.map((i) => [i.rank, i.userId])).toEqual([
      [1, 1],
      [2, 3],
    ]);
  });

  it('lists no player excluded from event points', async () => {
    await h.pg.exec(`UPDATE "User" SET flags = ${UserFlag.ExcludeFromEventPoints} WHERE id = 2`);
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect((await roster('owned')).items.map((i) => i.userId)).toEqual([1, 3]);
  });

  // The owned board is the roster's alone: its failure must not stop the other boards or the rungs.
  it('still writes the other boards when the owned count fails', async () => {
    fake.zsets.clear();
    dbMock.dbRead.cosmeticShopItem.findMany.mockRejectedValue(new Error('db down'));
    const result = await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect(result).toMatchObject({ players: 3, owners: null });
    expect(await boardCounts()).toEqual(WRITTEN);
    await h.recover();
    // No owned board to fall back on: the roster still lists the placers, owning 0.
    expect((await roster('ornaments')).items.map((i) => [i.userId, i.stats])).toEqual([
      [2, [0, 3, 1]],
      [1, [0, 3, 1]],
      [3, [0, 1, 1]],
    ]);
  });

  it('drops a player excluded from event points since the last owned read, even while the owned read fails', async () => {
    await h.pg.exec(`UPDATE "User" SET flags = ${UserFlag.ExcludeFromEventPoints} WHERE id = 2`);
    dbMock.dbRead.cosmeticShopItem.findMany.mockRejectedValue(new Error('db down'));
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect(storedHas(2)).toEqual([false, false, false]);
  });

  it('keeps an opted-out placer off the roster while the owned read fails', async () => {
    await h.pg.exec(`UPDATE "User" SET settings = '{}' WHERE id = 2`);
    dbMock.dbRead.cosmeticShopItem.findMany.mockRejectedValue(new Error('db down'));
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect(storedHas(2)).toEqual([false, false, false]);
  });

  // The roster is written before the rungs, so a rung failure cannot leave it to expire.
  it('writes the roster boards even when the rung step throws', async () => {
    fake.zsets.clear();
    const failing = {
      machineryOn: vi.fn(async () => true),
      launched: vi.fn(async (): Promise<boolean> => {
        throw new Error('rungs down');
      }),
    };
    await expect(refreshTreeFarmBoards(AFTER_START, failing)).rejects.toThrow('rungs down');
    expect([1, 2, 3].map(storedHas)).toEqual([
      [true, true, true],
      [true, true, true],
      [true, true, true],
    ]);
  });

  // A failed owned read keeps the last owned counts, so the three sorts stay one set and live.
  it('keeps the last owned counts when the owned read fails', async () => {
    dbMock.dbRead.cosmeticShopItem.findMany.mockRejectedValue(new Error('db down'));
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect((await roster('owned')).items.map((i) => [i.userId, i.stats])).toEqual([
      [2, [3, 3, 1]],
      [1, [2, 3, 1]],
      [3, [0, 1, 1]],
    ]);
  });

  // The Cheer Board lists only players who opted in, as the team rosters do, and so do the top-10s.
  it('lists only players who opted in, on every sort and on the top-10 boards', async () => {
    await h.pg.exec(`UPDATE "User" SET settings = '{}' WHERE id = 2`);
    await h.pg.exec(
      `UPDATE "User" SET settings = '{"eventRosterOptIn": {"other-event": true}}' WHERE id = 3`
    );
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect(await listed()).toEqual([[1], [1], [1]]);
    expect(await boardCounts()).toEqual({ ornaments: [[1, 3]], trees: [[1, 1]] });
  });

  it('shows no roster rows to a signed-out viewer or one who has not opted in', async () => {
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    await h.pg.exec(`UPDATE "User" SET settings = '{}' WHERE id = 3`);
    const hidden = { updatedAt: null, total: 0, nextCursor: null, items: [] };
    expect(await roster('owned', 0, 24, null)).toEqual(hidden);
    expect(await roster('owned', 0, 24, 3)).toEqual(hidden);
    await h.recover();
    // The control: an opted-in viewer at the same moment sees the roster.
    expect((await roster('owned', 0, 24, 1)).items.map((i) => i.userId)).toEqual([2, 1]);
  });

  // The stored roster sets, not the read: getTreeFarmRoster re-checks opt-in per page, so a read
  // alone still passes when the removal or the refresh's opt-in filter is broken.
  const storedHas = (userId: number) => {
    const keys = boardKeys();
    return [keys.owned, keys.rosterOrnaments, keys.rosterTrees].map(
      (key) => fake.zsets.get(key)?.has(String(userId)) ?? false
    );
  };

  it('takes a player off every sort at once when they opt out, and lists them on opting in', async () => {
    expect(storedHas(2)).toEqual([true, true, true]);
    await setTreeFarmRosterOptIn(2, false);
    expect(await getMyTreeFarmRosterOptIn(2)).toEqual({ optedIn: false });
    expect(storedHas(2)).toEqual([false, false, false]);
    expect(await listed()).toEqual([
      [1, 3],
      [1, 3],
      [3, 1],
    ]);
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect(storedHas(2)).toEqual([false, false, false]);
    expect(await listed()).toEqual([
      [1, 3],
      [1, 3],
      [3, 1],
    ]);
    await setTreeFarmRosterOptIn(2, true);
    expect(await getMyTreeFarmRosterOptIn(2)).toEqual({ optedIn: true });
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect(storedHas(2)).toEqual([true, true, true]);
    expect(await listed()).toEqual([
      [2, 1, 3],
      [2, 1, 3],
      [3, 2, 1],
    ]);
  });

  it('leaves an ornament withheld from the shop out of the owned count and the shelf', async () => {
    dbMock.dbRead.cosmeticShopItem.findMany.mockResolvedValue([
      {
        cosmeticId: O4,
        addedById: 7,
        status: 'Rejected',
        meta: { displayApproved: false },
        rejectionReason: 'withheld',
        cosmetic: { createdById: 7 },
      },
    ] as never);
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect((await roster('owned')).items.map((i) => [i.userId, i.stats[0]])).toEqual([
      [2, 2],
      [1, 2],
      [3, 0],
    ]);
    await h.recover();
    expect((await getOwnedOrnaments([2])).get(2)?.map((o) => o.cosmeticId)).toEqual([O1, O2]);
  });

  // civitai/civitai#11950: with no valid pick, show the first ornament. The boards ignore "off"
  // (the picker's None tile).
  describe('showcase', () => {
    const pick = (userId: number, cosmeticId: number | typeof SHOWCASE_OFF) =>
      h.pg.query(
        `UPDATE "User" SET settings = settings || jsonb_build_object($2::text, jsonb_build_object($3::text, $4::jsonb)) WHERE id = $1`,
        [userId, SHOWCASE_SETTING, EVENT, JSON.stringify(cosmeticId)]
      );
    const showcase = async (ids: number[]) => {
      const shown = await getShowcaseOrnaments(ids);
      return ids.map((id) => shown.get(id)?.cosmeticId);
    };

    it('shows the first ornament obtained when there is no pick, and an explicit pick over it', async () => {
      await pick(1, O2);
      expect(await showcase([1, 2, 3])).toEqual([O2, O4, undefined]);
    });

    it('falls back to the first ornament when the pick is no longer held or is rated off', async () => {
      await pick(1, O4);
      await pick(2, RATED);
      expect(await showcase([1, 2])).toEqual([O1, O4]);
    });

    it('shows the first ornament of a player who switched the showcase off', async () => {
      await pick(2, SHOWCASE_OFF);
      expect(await showcase([1, 2])).toEqual([O1, O4]);
    });

    // This schema has no "Image" table: answer the roster's profile-picture read empty, since a
    // failed query can drop the shared harness connection under the showcase reads running beside it.
    const roster = () => {
      dbMock.dbRead.$queryRaw.mockImplementation(((...args: never[]) => {
        const text = String((args[0] as { sql?: string })?.sql ?? args[0]);
        if (/JOIN\s+"Image"/.test(text)) return Promise.resolve([]);
        return (h.prisma.$queryRaw as (...a: never[]) => Promise<unknown>)(...args);
      }) as never);
      return getTreeFarmRoster({ sort: 'owned', viewerId: 1 });
    };

    it('carries the default onto the roster rows, off switch or not', async () => {
      await pick(2, SHOWCASE_OFF);
      const page = await roster();
      expect(page.items.map((i) => [i.userId, i.showcase?.cosmeticId ?? null])).toEqual([
        [2, O4],
        [1, O1],
        [3, null],
      ]);
    });

    // Player 3 owns no ornament; what they hung stands in, unless every shelf hides it.
    const hang = (cosmeticId: number) =>
      h.pg.query(
        `UPDATE "Placement" SET data = data || jsonb_build_object('cosmeticId', $1::int) WHERE "placerId" = 3`,
        [cosmeticId]
      );

    it('shows the ornament hung most by a player who owns none', async () => {
      await hang(O2);
      expect(await showcase([3])).toEqual([O2]);
    });

    it('shows no hung ornament that the shop withholds', async () => {
      await hang(O2);
      dbMock.dbRead.cosmeticShopItem.findMany.mockResolvedValue([
        {
          cosmeticId: O2,
          addedById: 7,
          status: 'Rejected',
          meta: { displayApproved: false },
          rejectionReason: 'withheld',
          cosmetic: { createdById: 7 },
        },
      ] as never);
      expect(await showcase([3])).toEqual([undefined]);
    });

    it('skips a first ornament withheld from the shop for the next one', async () => {
      dbMock.dbRead.cosmeticShopItem.findMany.mockResolvedValue([
        {
          cosmeticId: O4,
          addedById: 7,
          status: 'Rejected',
          meta: { displayApproved: false },
          rejectionReason: 'withheld',
          cosmetic: { createdById: 7 },
        },
      ] as never);
      expect(await showcase([2])).toEqual([O1]);
    });
  });

  // A job run that read before the opt-out, or a lagging replica, writes them back onto the boards.
  it('leaves off a player whose opt-out the boards have not caught up with', async () => {
    await h.pg.exec(`UPDATE "User" SET settings = '{}' WHERE id = 2`);
    expect(await listed()).toEqual([
      [1, 3],
      [1, 3],
      [3, 1],
    ]);
  });

  it('lists an owner who placed nothing on every sort, with zeros', async () => {
    await h.pg.exec(`INSERT INTO "User" (id) VALUES (4)`);
    await h.pg.exec(
      `INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "claimKey") VALUES (4, ${O1}, 'claimed')`
    );
    await optIn(4);
    await refreshTreeFarmBoards(AFTER_START, gates(false));
    expect(storedHas(4)).toEqual([true, true, true]);
    for (const sort of ['owned', 'ornaments', 'trees'] as const) {
      const page = await roster(sort);
      expect([sort, page.total, page.items.find((i) => i.userId === 4)?.stats]).toEqual([
        sort,
        4,
        [1, 0, 0],
      ]);
      await h.recover();
    }
  });

  // Empty on failure: an unread opt-in lists nobody, not everybody.
  it('lists nobody when the opt-in check fails', async () => {
    dbMock.dbWrite.$queryRaw.mockRejectedValueOnce(new Error('primary down'));
    // Hidden whole, the total too: the viewer's own opt-in is unread.
    expect(await roster('owned')).toEqual({
      updatedAt: null,
      total: 0,
      nextCursor: null,
      items: [],
    });
  });

  it('ranks a later page from the players above it', async () => {
    const page = await roster('ornaments', 1, 1);
    expect(page.items.map((i) => [i.rank, i.userId])).toEqual([[1, 1]]);
    expect(page.nextCursor).toBe(2);
    await h.recover();
    // Two players above share one count, so the next place is 2.
    const after = await roster('ornaments', 2, 1);
    expect(after.items.map((i) => [i.rank, i.userId])).toEqual([[2, 3]]);
    expect(after.nextCursor).toBeNull();
  });
});
