import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import {
  boardRowsSql,
  participationAvailableQuery,
  treesShippedSql,
} from '~/server/events/tree-farm/boards.service';
import { UserFlag } from '~/shared/constants/user-flags.constants';
import {
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';

/**
 * The boards, the goal and the milestone claim check against real rows: who counts, from when, on
 * which trees. Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "User" (
    id int PRIMARY KEY, "createdAt" timestamp(3) NOT NULL DEFAULT '2020-01-01', "bannedAt" timestamp(3),
    "deletedAt" timestamp(3), flags int NOT NULL DEFAULT 0, meta jsonb NOT NULL DEFAULT '{}',
    muted boolean NOT NULL DEFAULT false, "excludeFromLeaderboards" boolean NOT NULL DEFAULT false,
    "isModerator" boolean, settings jsonb NOT NULL DEFAULT '{}'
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
`;

const AFTER = new Date(START.getTime() + 60 * 60 * 1000);
const BEFORE = new Date(START.getTime() - 60 * 60 * 1000);

const USERS = {
  player: 1,
  second: 2,
  banned: 3,
  muted: 4,
  moderator: 5,
  testerOnly: 6,
  removedOnly: 7,
  failedTreeOnly: 8,
  none: 9,
  otherEvent: 10,
  excludedFromEvents: 11,
  participationBanned: 12,
  excludedFromLeaderboards: 13,
  deleted: 14,
  memorialized: 15,
};
const TREES = {
  shipped: 1,
  line: 2,
  failed: 3,
  shippedBeforeStart: 4,
  otherEvent: 5,
  unpublishedBeforeStart: 6,
};
const IMAGE = (tree: number) => 100 + tree;

let pg: PGlite;
let raw: ReturnType<typeof pgliteRaw>;

async function ornament(
  placerId: number,
  tree: number,
  { createdAt = AFTER, status = 'approved', event = EVENT } = {}
) {
  const { rows } = await pg.query<{ id: number }>(
    `INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", status, data, "createdAt")
     VALUES ('sticker', 'image', $1, $2, $3, $4, $5) RETURNING id`,
    [
      IMAGE(tree),
      placerId,
      status,
      JSON.stringify({ event, treeId: tree, waiver: 'event' }),
      createdAt,
    ]
  );
  return rows[0].id;
}

let playerFirstOrnament: number;

beforeAll(async () => {
  pg = await PGlite.create();
  await pg.exec(SCHEMA);
  raw = pgliteRaw(pg);
  for (const id of Object.values(USERS))
    await pg.query(`INSERT INTO "User" (id) VALUES ($1)`, [id]);
  await pg.query(`UPDATE "User" SET "bannedAt" = now() WHERE id = $1`, [USERS.banned]);
  await pg.query(`UPDATE "User" SET muted = true WHERE id = $1`, [USERS.muted]);
  await pg.query(`UPDATE "User" SET "deletedAt" = now() WHERE id = $1`, [USERS.deleted]);
  await pg.query(`UPDATE "User" SET flags = $2 WHERE id = $1`, [
    USERS.memorialized,
    UserFlag.Memorialized,
  ]);
  await pg.query(`UPDATE "User" SET "isModerator" = true WHERE id = $1`, [USERS.moderator]);
  await pg.query(`UPDATE "User" SET "excludeFromLeaderboards" = true WHERE id = $1`, [
    USERS.excludedFromLeaderboards,
  ]);
  await pg.query(`UPDATE "User" SET flags = $2 WHERE id = $1`, [
    USERS.excludedFromEvents,
    UserFlag.ExcludeFromEventPoints,
  ]);
  await pg.query(
    `UPDATE "User" SET meta = '{"contestBanDetails": {"bannedAt": "2026-11-01T00:00:00Z"}}' WHERE id = $1`,
    [USERS.participationBanned]
  );

  const tree = async (
    id: number,
    event: string,
    status: string,
    shippedAt: Date | null,
    published = shippedAt !== null
  ) => {
    await pg.query(`INSERT INTO "Post" (id, "publishedAt") VALUES ($1, $2)`, [
      id,
      published ? shippedAt : null,
    ]);
    await pg.query(
      `INSERT INTO "EventTree" (id, event, status, "imageId", "postId", "shippedAt") VALUES ($1, $2, $3, $4, $1, $5)`,
      [id, event, status, IMAGE(id), shippedAt]
    );
  };
  await tree(TREES.shipped, EVENT, 'shipped', AFTER);
  await tree(TREES.line, EVENT, 'line', null);
  await tree(TREES.failed, EVENT, 'failed', null);
  await tree(TREES.shippedBeforeStart, EVENT, 'shipped', BEFORE);
  await tree(TREES.otherEvent, 'some-other-event', 'shipped', AFTER);
  // Shipped in the preview, then unpublished by the preview reset.
  await tree(TREES.unpublishedBeforeStart, EVENT, 'shipped', BEFORE, false);

  // The player: two on one shipped tree (one tree helped ship, not two) and one on a line tree.
  playerFirstOrnament = await ornament(USERS.player, TREES.shipped);
  await ornament(USERS.player, TREES.shipped);
  await ornament(USERS.player, TREES.line);
  await ornament(USERS.second, TREES.shipped);
  // Tester play before the start never counts, even on a tree that shipped after it.
  await ornament(USERS.second, TREES.shippedBeforeStart, { createdAt: BEFORE });
  await ornament(USERS.testerOnly, TREES.shipped, { createdAt: BEFORE });
  for (const user of [
    USERS.banned,
    USERS.deleted,
    USERS.memorialized,
    USERS.muted,
    USERS.moderator,
    USERS.excludedFromEvents,
    USERS.participationBanned,
    USERS.excludedFromLeaderboards,
  ])
    await ornament(user, TREES.shipped);
  await ornament(USERS.removedOnly, TREES.shipped, { status: 'removed' });
  await ornament(USERS.failedTreeOnly, TREES.failed);
  await ornament(USERS.otherEvent, TREES.otherEvent, { event: 'some-other-event' });
});

afterAll(async () => {
  await pg?.close();
});

const board = async (keptOff: number[] = [], preview = false) =>
  (
    (await raw.queryRaw(boardRowsSql(keptOff, preview))) as {
      userId: number;
      ornaments: number;
      trees: number;
      optedIn: boolean;
    }[]
  )
    .map((row) => ({ ...row }))
    .sort((a, b) => a.userId - b.userId);

describe('tree farm boards', () => {
  // Moderators and the site-leaderboard opt-out play like anyone; only the event flag, a ban or a
  // mute keeps a player off, as in the Birthday event.
  it('counts ornaments since the start, and each shipped tree once per player', async () => {
    expect(await board()).toEqual([
      { userId: USERS.player, ornaments: 3, trees: 1, optedIn: false },
      { userId: USERS.second, ornaments: 1, trees: 1, optedIn: false },
      { userId: USERS.moderator, ornaments: 1, trees: 1, optedIn: false },
      { userId: USERS.excludedFromLeaderboards, ornaments: 1, trees: 1, optedIn: false },
    ]);
  });

  it('leaves out a kept-off ornament', async () => {
    const rows = await board([playerFirstOrnament]);
    expect(rows.find((row) => row.userId === USERS.player)).toEqual({
      userId: USERS.player,
      ornaments: 2,
      trees: 1,
      optedIn: false,
    });
  });

  it('counts only trees of this event shipped since the start', async () => {
    expect(await raw.queryRaw(treesShippedSql(false))).toEqual([{ shipped: 1 }]);
  });

  // The preview counts tester play, so the board and goal move before launch.
  it('counts preview hangs and every tree still public, before the start', async () => {
    expect(await board([], true)).toEqual([
      { userId: USERS.player, ornaments: 3, trees: 1, optedIn: false },
      { userId: USERS.second, ornaments: 2, trees: 2, optedIn: false },
      { userId: USERS.moderator, ornaments: 1, trees: 1, optedIn: false },
      { userId: USERS.testerOnly, ornaments: 1, trees: 1, optedIn: false },
      { userId: USERS.excludedFromLeaderboards, ornaments: 1, trees: 1, optedIn: false },
    ]);
    // The tree the preview reset unpublished no longer counts.
    expect(await raw.queryRaw(treesShippedSql(true))).toEqual([{ shipped: 2 }]);
  });
});

describe('milestone claim check (the stored availableQuery)', () => {
  const stored = participationAvailableQuery();
  // How isCosmeticAvailable runs it: the only substitution, then $queryRawUnsafe with no values.
  const canClaim = async (userId: number) => {
    const { rows } = await pg.query<{ available: boolean }>(
      stored.replace(/\$\{userId\}/g, `${userId}`)
    );
    return rows[0].available;
  };

  it('carries no bind parameters, because it is run with none', () => {
    expect(stored).not.toMatch(/\$\d/);
  });

  it('lets a player who hung an ornament since the start claim, moderators included', async () => {
    expect(await canClaim(USERS.player)).toBe(true);
    expect(await canClaim(USERS.second)).toBe(true);
    expect(await canClaim(USERS.moderator)).toBe(true);
  });

  // Product decision: the points flag and a participation ban take the
  // leaderboard, not the milestones; only a mute does.
  it.each([
    ['excluded from events', USERS.excludedFromEvents],
    ['participation-banned', USERS.participationBanned],
  ])('lets a user %s claim', async (_, userId) => {
    expect(await canClaim(userId)).toBe(true);
  });

  it.each([
    ['banned', USERS.banned],
    ['deleted', USERS.deleted],
    ['memorialized', USERS.memorialized],
    ['muted', USERS.muted],
    ['hung only before the start', USERS.testerOnly],
    ['whose only ornament was removed', USERS.removedOnly],
    ['who hung only on a failed tree', USERS.failedTreeOnly],
    ['who hung nothing', USERS.none],
    ['who hung only on another event', USERS.otherEvent],
  ])('refuses a user %s', async (_, userId) => {
    expect(await canClaim(userId)).toBe(false);
  });
});
