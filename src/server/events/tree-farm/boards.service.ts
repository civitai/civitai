import { Prisma } from '@prisma/client';
import { chunk } from 'lodash-es';
import { dbRead, dbWrite } from '~/server/db/client';
import { eventInGoodStandingSql } from '~/server/events/player-eligibility';
import { treeFarmCreditSql, treeFarmParticipantSql } from '~/server/events/tree-farm/player';
import { logToAxiom, safeError } from '~/server/logging/client';
import { cosmeticCache } from '~/server/redis/caches';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { fetchThroughCache, refreshFetchThroughCache } from '~/server/utils/cache-helpers';
import { cosmeticQueryPasses, isCosmeticWindowOpen } from '~/server/services/cosmetic.service';
import type { TreeFarmMilestoneReason } from '~/shared/constants/treefarm2026.constants';
import { toUtcTimestamp } from '@civitai/db/kysely';
import { ROSTER_SETTING, rosterOptedInSql } from '~/server/events/points/roster-sync';
import { getEventUserMap } from '~/server/services/event.service';
import { getUserSettings, patchUserSettings } from '~/server/services/user.service';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import { keptOffPlacementIds } from '~/server/services/sticker-placement.service';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import { inlineSqlValues } from '~/server/utils/sql-inline';
import { isTreeFarmLaunched, sendLineChanged } from './live';
import {
  computeNextMilestoneTarget,
  hoursSinceTreeFarmStart,
  paceWindowStart,
} from './milestone-pace';
import { stickerOrnamentEverSql } from './ornament-row';
import { getPaceKnobs } from './tuning';
import { SHOWCASE_OFF, SHOWCASE_SETTING } from '~/server/events/showcase-hat';
import { getWithheldCosmeticIds } from '~/server/services/creator-shop-withheld';
import { STICKER_PLACEMENT_RATING_MASK } from '~/shared/constants/cosmetic-flags.constants';
import {
  TREE_FARM_2026_ENDS_AT,
  TREE_FARM_2026_EVENT,
  TREE_FARM_2026_MILESTONE_KEY,
  TREE_FARM_2026_PREVIEW_FROM,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';
import { Flags } from '~/shared/utils/flags';

const EVENT = TREE_FARM_2026_EVENT;
const START = TREE_FARM_2026_STARTS_AT;

/** Milestone cosmetics stay claimable until this (UTC), a week after the event ends. */
export const TREE_FARM_CLAIM_END = new Date('2027-01-08T00:00:00.000Z');

/**
 * Community-goal ladder, in unlock order: each rung opens its cosmetic for claiming once its target
 * of trees has shipped since the start. Cosmetics are found by exact name, never by id. Targets are
 * not here: each is picked when the rung before it unlocks and stored in KeyValue
 * (MILESTONE_TARGETS_KEY), so players only ever see the next one.
 */
export const TREE_FARM_MILESTONES = [
  { id: 'badge', cosmeticName: 'Tree Farm Ornament Badge' },
  { id: 'garland', cosmeticName: 'Tree Farm Ornament Garland' },
  { id: 'frame-anim', cosmeticName: 'Tree Farm Twinkle Frame (Animated)' },
  { id: 'background-anim', cosmeticName: 'Tree Farm Snowy Farm (Animated)' },
  { id: 'nameplate', cosmeticName: 'Tree Farm Evergreen Nameplate' },
  { id: 'badge-anim', cosmeticName: 'Tree Farm Badge (Animated)' },
] as const;

export type TreeFarmRungId = (typeof TREE_FARM_MILESTONES)[number]['id'];
export const TREE_FARM_RUNG_IDS = TREE_FARM_MILESTONES.map((rung) => rung.id) as [
  TreeFarmRungId,
  ...TreeFarmRungId[]
];

/** `{ [rungId]: trees }`. Written only through applyMilestoneTarget: by a moderator, or paced by the job. */
export const MILESTONE_TARGETS_KEY = `${EVENT}:milestone-targets`;
// Only the first rung has a target before anyone sets one; a later default would reveal a number nobody picked.
const FIRST_TARGET_DEFAULT = 50;

export type TreeFarmBoard = 'ornaments' | 'trees';
export type TreeFarmRosterSort = 'owned' | TreeFarmBoard;
const ROSTER_STATS = ['owned', 'ornaments', 'trees'] as const;
const ROSTER_PAGE_MAX = 48;
/** Deepest offset a roster page may start at; the procedure's input cap. */
export const ROSTER_CURSOR_MAX = 10_000;

const BOARD_TTL_S = 10 * 60;
const BOARD_LIMIT = 100;

/** One hash tag for every part, so a part and its `:next` copy share a cluster slot (RENAME). */
export function boardKeys() {
  const root = `${REDIS_KEYS.EVENT.TREE_FARM_BOARDS}:{${EVENT}}` as const;
  return {
    ornaments: `${root}:ornaments` as const,
    trees: `${root}:trees` as const,
    owned: `${root}:owned` as const,
    rosterOrnaments: `${root}:roster-ornaments` as const,
    rosterTrees: `${root}:roster-trees` as const,
    goal: `${root}:goal` as const,
  };
}

// Who may claim a milestone. Not treeFarmHangerSql: its account-age branch binds a Date, which cannot
// be stored as text, and placement already applied it to the ornament that makes a claimant a
// participant.
const claimantRawSql = (alias = 'u') => inlineSqlValues(treeFarmParticipantSql(Prisma.raw(alias)));
// The claimant rule before the mute-only change (good standing and not muted), kept only to
// recognise the text rungs opened with then. Delete once every open rung carries the current text.
const legacyClaimantRawSql = (alias = 'u') =>
  inlineSqlValues(
    Prisma.sql`${eventInGoodStandingSql(Prisma.raw(alias))} AND ${Prisma.raw(
      alias
    )}.muted IS NOT TRUE`
  );

/**
 * The milestone cosmetics' availableQuery. Must be plain text with no bind parameters:
 * isCosmeticAvailable runs it through $queryRawUnsafe, substituting only ${userId}.
 */
export function participationAvailableQuery() {
  return `SELECT (${participationText('${userId}')}) AS available`;
}

/** The exact text a rung stored when it opened under the legacy claimant rule. */
export function legacyParticipationAvailableQuery() {
  return `SELECT (${participationText('${userId}', legacyClaimantRawSql)}) AS available`;
}

/** Whether the user `user` (a SQL expression) may claim a milestone; plain text, no bind parameters. */
const participationText = (user: string, claimant = claimantRawSql) => `EXISTS (
  SELECT 1 FROM "Placement" p JOIN "EventTree" t ON t."imageId" = p."targetId"
  WHERE p."placerId" = ${user} AND p.status = 'approved' AND p.surface = 'sticker'
    AND p."targetType" = 'image' AND p.data->>'event' = '${EVENT}'
    AND p."createdAt" >= '${toUtcTimestamp(START)}'::timestamp
    AND t.event = '${EVENT}' AND t.status <> 'failed'
) AND EXISTS (SELECT 1 FROM "User" u WHERE u.id = ${user} AND ${claimant('u')})`;

/**
 * Users who may claim a milestone, by the availableQuery itself, with how many of `cosmeticIds` each
 * does not own yet. Users who own them all are left out.
 */
export async function getUnclaimedMilestoneCounts(cosmeticIds: number[]) {
  if (!cosmeticIds.length) return [];
  return dbRead.$queryRaw<{ userId: number; unclaimed: number }[]>`
    WITH c AS MATERIALIZED (
      -- From the event's trees on the Placement targetId index: a whole-table scan otherwise.
      SELECT id FROM (
        SELECT DISTINCT p."placerId" AS id FROM "EventTree" t
        JOIN "Placement" p ON p.surface = 'sticker' AND p."targetType" = 'image'
          AND p."targetId" = t."imageId" AND p.status = 'approved'
        WHERE t.event = ${EVENT} AND t.status <> 'failed'
      ) placers
      WHERE ${Prisma.raw(participationText('placers.id'))}
    )
    SELECT c.id AS "userId", COUNT(*)::int AS unclaimed
    FROM c
    CROSS JOIN unnest(${cosmeticIds}::int[]) AS r("cosmeticId")
    WHERE NOT EXISTS (
        SELECT 1 FROM "UserCosmetic" uc WHERE uc."userId" = c.id AND uc."cosmeticId" = r."cosmeticId"
      )
    GROUP BY c.id
  `;
}

type BoardRow = { userId: number; ornaments: number; trees: number; optedIn: boolean };

/** `owned` has no public board; it exists only for the roster. */
function rosterKeys() {
  const keys = boardKeys();
  return { owned: keys.owned, ornaments: keys.rosterOrnaments, trees: keys.rosterTrees };
}

const rosterOptedIn = () => rosterOptedInSql(EVENT);

/** Ornament placements a moderator's sticker rating keeps off their tree; none unless an ornament is rated. */
async function keptOffOrnamentIds(tx: Prisma.TransactionClient) {
  const used = await tx.$queryRaw<{ cosmeticId: number }[]>`
    SELECT DISTINCT (p.data->>'cosmeticId')::int AS "cosmeticId"
    FROM "EventTree" t
    JOIN "Placement" p ON p.surface = 'sticker' AND p."targetType" = 'image'
      AND p."targetId" = t."imageId" AND p.status = 'approved'
    WHERE t.event = ${EVENT} AND t."imageId" IS NOT NULL AND p.data->>'event' = ${EVENT}
      AND p.data->>'cosmeticId' IS NOT NULL
  `;
  if (!used.length) return [];
  const cosmetics = await cosmeticCache.fetch(used.map((row) => row.cosmeticId));
  const rated = used.map((row) => row.cosmeticId).filter((id) => isRatedOff(cosmetics[id]));
  if (!rated.length) return [];

  const rows = await tx.$queryRaw<{ id: number; targetId: number; cosmeticId: number }[]>`
    SELECT p.id, p."targetId", (p.data->>'cosmeticId')::int AS "cosmeticId"
    FROM "EventTree" t
    JOIN "Placement" p ON p.surface = 'sticker' AND p."targetType" = 'image'
      AND p."targetId" = t."imageId" AND p.status = 'approved'
    WHERE t.event = ${EVENT} AND t."imageId" IS NOT NULL AND p.data->>'event' = ${EVENT}
      AND (p.data->>'cosmeticId')::int = ANY(${rated}::int[])
  `;
  return [...(await keptOffPlacementIds(rows))];
}

/** The tester preview: before the start, counts include tester play so testers see them move. */
export const isTreeFarmPreview = (now: Date) => now < START;

/**
 * A shipped tree `t` that counts. From the start: shipped since then. In the preview: while its post
 * is public, so the preview reset, which unpublishes every preview tree, takes the counts to zero.
 */
const countedShipSql = (preview: boolean) =>
  preview
    ? Prisma.sql`EXISTS (SELECT 1 FROM "Post" po WHERE po.id = t."postId" AND po."publishedAt" IS NOT NULL)`
    : Prisma.sql`t."shippedAt" >= ${START}`;

export const treesShippedSql = (preview: boolean) => Prisma.sql`
  SELECT count(*)::int AS shipped FROM "EventTree" t
  WHERE t.event = ${EVENT} AND t.status = 'shipped' AND ${countedShipSql(preview)}
`;

export const GOAL_ETA_PACE_HOURS = 3;

const treesShippedPaceSql = (windowStart: Date, preview = false) => Prisma.sql`
  SELECT count(*)::int AS shipped, count(*) FILTER (WHERE t."shippedAt" >= ${windowStart})::int AS recent
  FROM "EventTree" t
  WHERE t.event = ${EVENT} AND t.status = 'shipped' AND ${countedShipSql(preview)}
`;

/**
 * Per player since the start (in the preview, all of it): approved ornaments on this event's trees
 * (failed trees and kept-off placements excluded), and distinct counted shipped trees carrying at
 * least one of them.
 */
export const boardRowsSql = (keptOff: number[], preview: boolean) => Prisma.sql`
  SELECT p."placerId" AS "userId",
         count(*)::int AS ornaments,
         (count(DISTINCT t.id) FILTER (
           WHERE t.status = 'shipped' AND ${countedShipSql(preview)}))::int AS trees,
         bool_or(${rosterOptedIn()}) AS "optedIn"
  FROM "EventTree" t
  JOIN "Placement" p ON p.surface = 'sticker' AND p."targetType" = 'image'
    AND p."targetId" = t."imageId" AND p.status = 'approved'
    AND p.data->>'event' = ${EVENT} ${
  preview ? Prisma.empty : Prisma.sql`AND p."createdAt" >= ${START}`
}
    AND p.id <> ALL(${keptOff}::int[])
  JOIN "User" u ON u.id = p."placerId"
  WHERE t.event = ${EVENT} AND t."imageId" IS NOT NULL AND t.status <> 'failed'
    AND ${treeFarmCreditSql()}
  GROUP BY p."placerId"
`;

type OrnamentLookup = { name: string; data: unknown; flags?: number | null };

/** Rated off the trees by a moderator's sticker rating. */
const isRatedOff = (cosmetic: { flags?: number | null } | undefined) =>
  Flags.intersects(cosmetic?.flags ?? 0, STICKER_PLACEMENT_RATING_MASK);

/** Kept off every shelf, showcase and owned count: withheld from the shop, or rated off the trees. */
const isOrnamentHidden = (
  id: number,
  cosmetics: Record<number, OrnamentLookup | undefined>,
  withheld: Set<number>
) => withheld.has(id) || isRatedOff(cosmetics[id]);

async function loadOrnamentRules(ids: number[]) {
  const [cosmetics, withheld] = await Promise.all([
    cosmeticCache.fetch(ids, { bypassLocal: true }),
    getWithheldCosmeticIds(ids),
  ]);
  return { cosmetics, withheld };
}

export async function hiddenOrnamentIds(ids: number[]) {
  if (!ids.length) return [];
  const { cosmetics, withheld } = await loadOrnamentRules(ids);
  return ids.filter((id) => isOrnamentHidden(id, cosmetics, withheld));
}

const ornamentIdsSql = () => Prisma.sql`
  SELECT c.id FROM "Cosmetic" c WHERE ${stickerOrnamentEverSql()}
`;

/**
 * Per player: how many of the `shown` ornaments they hold, from any source. UserCosmetic has no
 * cosmeticId index; the planner skip-scans its (userId, cosmeticId) key instead.
 */
export const ownedRowsSql = (shown: number[]) => Prisma.sql`
  SELECT uc."userId", count(DISTINCT uc."cosmeticId")::int AS owned
  FROM "UserCosmetic" uc
  JOIN "User" u ON u.id = uc."userId"
  WHERE uc."cosmeticId" = ANY(${shown}::int[]) AND ${rosterOptedIn()}
    AND ${treeFarmCreditSql()}
  GROUP BY uc."userId"
`;

async function readCounts(preview: boolean, now: Date) {
  // Replica lag is fine for a rebuilt board.
  return dbRead.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '30s'`);
      // Outside the preview only ships since the start count, so the window is no longer than that.
      const hours = preview
        ? GOAL_ETA_PACE_HOURS
        : Math.min(GOAL_ETA_PACE_HOURS, hoursSinceTreeFarmStart(now));
      const since = new Date(now.getTime() - hours * 60 * 60_000);
      const [count] = await tx.$queryRaw<{ shipped: number; recent: number }[]>(
        treesShippedPaceSql(since, preview)
      );
      const keptOff = await keptOffOrnamentIds(tx);
      const rows = await tx.$queryRaw<BoardRow[]>(boardRowsSql(keptOff, preview));
      const pace = { trees: count?.recent ?? 0, hours };
      return { treesShipped: count?.shipped ?? 0, pace, rows };
    },
    { timeout: 60_000 }
  );
}

async function readOwnedRows() {
  const ornamentIds = (await dbRead.$queryRaw<{ id: number }[]>(ornamentIdsSql())).map((r) => r.id);
  const hidden = new Set(await hiddenOrnamentIds(ornamentIds));
  const shown = ornamentIds.filter((id) => !hidden.has(id));
  return dbRead.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '30s'`);
      return tx.$queryRaw<{ userId: number; owned: number }[]>(ownedRowsSql(shown));
    },
    { timeout: 40_000 }
  );
}

// Written to `:next` and swapped in one MULTI, so a reader never sees half a board; an empty board
// deletes the live key instead, because RENAME of a key never written throws.
async function writeBoard(key: string, members: { score: number; value: string }[]) {
  const next = `${key}:next`;
  await redis.del(next as never);
  for (const part of chunk(members, 1000)) await redis.zAdd(next, part);
  if (members.length) await redis.expire(next as never, BOARD_TTL_S);
  const multi = redis.multi();
  if (members.length) multi.rename(next, key).expire(key, BOARD_TTL_S);
  else multi.del(key);
  await multi.exec();
}

/** The top-10 boards list only opted-in players; `treesShipped`, the goal and the rungs count everyone. */
async function writeBoards(
  rows: BoardRow[],
  treesShipped: number,
  pace: GoalPace,
  preview: boolean,
  now: Date
) {
  const keys = boardKeys();
  const listed = rows.filter((row) => row.optedIn);
  await writeBoard(
    keys.ornaments,
    listed.map((row) => ({ score: row.ornaments, value: String(row.userId) }))
  );
  await writeBoard(
    keys.trees,
    listed
      .filter((row) => row.trees > 0)
      .map((row) => ({ score: row.trees, value: String(row.userId) }))
  );
  const record: GoalRecord = {
    treesShipped,
    pace,
    updatedAt: now.toISOString(),
    preview,
  };
  await redis.set(keys.goal, JSON.stringify(record), { EX: BOARD_TTL_S });
}

type GoalPace = { trees: number; hours: number };

type GoalRecord = {
  treesShipped: number;
  /** Ships in the `hours` before the run; absent on a record from before it existed. */
  pace?: GoalPace;
  updatedAt: string;
  preview?: boolean;
};

/**
 * The goal record the job writes beside the boards, or null. `stale` once the start has passed on
 * a run the preview wrote: until the job's first run after the start, every board still holds
 * tester play, so the boards, roster, ranks and goal read as not yet written.
 */
async function readGoalRecord(now = new Date()) {
  const raw = await redis.get(boardKeys().goal);
  if (!raw) return null;
  const goal = JSON.parse(raw) as GoalRecord;
  return { ...goal, stale: !!goal.preview && !isTreeFarmPreview(now) };
}

/**
 * For a run whose owned read failed: the last owned counts, kept only for players in this run's
 * rows, which passed the eligibility filters just now. Owners who placed nothing drop off until the
 * read recovers.
 */
async function lastOwnedRows(rows: BoardRow[]) {
  const eligible = new Set(rows.filter((row) => row.optedIn).map((row) => row.userId));
  const entries = await redis.zRangeWithScores(boardKeys().owned, 0, -1);
  return entries
    .map((entry) => ({ userId: Number(entry.value), owned: entry.score }))
    .filter((row) => eligible.has(row.userId));
}

/**
 * The three roster sorts order one set of players, with 0 for what they lack: everyone opted in who
 * placed or owns an ornament (both row sets are filtered to opted-in, eligible players).
 */
async function writeRosterBoards(rows: BoardRow[], owned: { userId: number; owned: number }[]) {
  const counts = new Map<number, { ornaments: number; trees: number; owned: number }>();
  for (const { userId, ornaments, trees, optedIn } of rows)
    if (optedIn) counts.set(userId, { ornaments, trees, owned: 0 });
  for (const { userId, owned: count } of owned) {
    const c = counts.get(userId);
    if (c) c.owned = count;
    else counts.set(userId, { ornaments: 0, trees: 0, owned: count });
  }
  const board = (stat: 'ornaments' | 'trees' | 'owned') =>
    [...counts].map(([userId, c]) => ({ score: c[stat], value: String(userId) }));
  const keys = rosterKeys();
  await writeBoard(keys.ornaments, board('ornaments'));
  await writeBoard(keys.trees, board('trees'));
  await writeBoard(keys.owned, board('owned'));
}

type RungCosmetic = {
  id: number;
  name: string;
  type: string;
  availableStart: Date | null;
  availableEnd: Date | null;
  availableQuery: string | null;
  data: unknown;
};

/**
 * A target counts only if it is a whole number above the last valid one before it. An unset or
 * invalid target on an unopened rung leaves every later rung unset too. On an opened rung it does
 * not: that rung is past, and blocking on it would jam the ladder with no way to set the next.
 */
export function validTargets(raw: unknown[], opened: boolean[] = []): (number | null)[] {
  let prev = 0;
  let blocked = false;
  return raw.map((value, index) => {
    if (!blocked && typeof value === 'number' && Number.isInteger(value) && value > prev) {
      prev = value;
      return value;
    }
    if (!opened[index]) blocked = true;
    return null;
  });
}

async function getMilestoneTargets(db: typeof dbRead | typeof dbWrite) {
  const [row] = await db.$queryRaw<{ value: unknown }[]>`
    SELECT value FROM "KeyValue" WHERE key = ${MILESTONE_TARGETS_KEY}
  `;
  const stored =
    row?.value && typeof row.value === 'object' && !Array.isArray(row.value)
      ? (row.value as Record<string, unknown>)
      : {};
  return TREE_FARM_MILESTONES.map(
    (rung, index) => stored[rung.id] ?? (index === 0 ? FIRST_TARGET_DEFAULT : undefined)
  );
}

/** A Tree Farm milestone reward, the Cosmetic row aliased `c`. */
export const milestoneCosmeticSql = Prisma.sql`c.source = 'Claim'
  AND c.data ->> ${TREE_FARM_2026_MILESTONE_KEY} = ${EVENT}`;

/** A name matching 2+ cosmetics yields null; openReachedRungs logs it. */
async function readRungCosmetics(db: typeof dbRead | typeof dbWrite) {
  const names = TREE_FARM_MILESTONES.map((rung) => rung.cosmeticName);
  const [rows, rawTargets] = await Promise.all([
    db.$queryRaw<RungCosmetic[]>`
      SELECT c.id, c.name, c.type::text AS type, c."availableStart", c."availableEnd", c."availableQuery", c.data
      FROM "Cosmetic" c WHERE c.name = ANY(${names}::text[]) AND ${milestoneCosmeticSql}
    `,
    getMilestoneTargets(db),
  ]);
  const byName = new Map<string, RungCosmetic[]>();
  for (const row of rows) byName.set(row.name, [...(byName.get(row.name) ?? []), row]);
  const rungs = TREE_FARM_MILESTONES.map((rung) => {
    const matches = byName.get(rung.cosmeticName) ?? [];
    return { rung, cosmetic: matches.length === 1 ? matches[0] : null, matches: matches.length };
  });
  const targets = validTargets(
    rawTargets,
    rungs.map((r) => hasOpened(r.cosmetic))
  );
  return rungs.map((r, index) => ({
    ...r,
    at: targets[index],
    stored: rawTargets[index] !== undefined,
  }));
}

const RUNG_CACHE_KEY = `${EVENT}:rungs:view` as const;
const RUNG_CACHE_OPTIONS = { ttl: 30 };
/**
 * For page reads, up to the TTL stale. The refill reads the primary: a replica read finishing after
 * refreshRungCache would put a just-opened rung back to closed for a TTL.
 */
const getRungCosmetics = () =>
  fetchThroughCache(RUNG_CACHE_KEY, () => readRungCosmetics(dbWrite), RUNG_CACHE_OPTIONS);

const refreshRungCache = () =>
  refreshFetchThroughCache(RUNG_CACHE_KEY, () => readRungCosmetics(dbWrite), RUNG_CACHE_OPTIONS);

type Rung = Awaited<ReturnType<typeof readRungCosmetics>>[number];

/** Each rung's target and its cosmetic's start, from the primary: what the preview reset reports. */
export async function getTreeFarmRungState() {
  return (await readRungCosmetics(dbWrite)).map(({ rung, at, cosmetic }) => ({
    rung: rung.id,
    at,
    availableStart: cosmetic?.availableStart ?? null,
  }));
}

/** Rungs whose cosmetic has opened by `now`, with its claim window. */
export async function getOpenedTreeFarmRungs(now = new Date()) {
  return (await getRungCosmetics()).flatMap(({ rung, at, cosmetic }) =>
    hasOpened(cosmetic, now)
      ? [
          {
            rung: rung.id,
            at,
            cosmeticId: cosmetic.id,
            availableStart: cosmetic.availableStart,
            availableEnd: cosmetic.availableEnd,
          },
        ]
      : []
  );
}

// A start set by hand for later does not count until it arrives.
const hasOpened = (
  cosmetic: RungCosmetic | null,
  now = new Date()
): cosmetic is RungCosmetic & { availableStart: Date } =>
  !!cosmetic?.availableStart && cosmetic.availableStart <= now;

/** Index of the first rung whose cosmetic has not opened; -1 once every rung has. */
const nextRungIndex = (rungs: Rung[]) => rungs.findIndex((r) => !hasOpened(r.cosmetic));

/**
 * The rungs players see in full: every opened rung and the next one. A later rung's target and
 * reward never leave the server; getTreeFarmGoal sends only its id, name and cosmetic type.
 */
export function revealedRungs(rungs: Rung[]) {
  const next = nextRungIndex(rungs);
  return next === -1 ? rungs : rungs.slice(0, next + 1);
}

// After ENDS_AT the end-of-event job removes an eventOnly cosmetic from every holder, so its claims close at ENDS_AT.
const claimEnd = (cosmetic: RungCosmetic) =>
  (cosmetic.data as { eventOnly?: unknown } | null)?.eventOnly === true
    ? TREE_FARM_2026_ENDS_AT
    : TREE_FARM_CLAIM_END;

/**
 * Opens rungs strictly in order: one opens only after the rung before it has. `onPaced` runs when
 * the next rung's target was set from the pace, which changes the goal with no rung opening.
 */
export async function openReachedRungs(treesShipped: number, now: Date, onPaced?: () => void) {
  const opened: number[] = [];
  const requeried: number[] = [];
  const query = participationAvailableQuery();
  const legacy = legacyParticipationAvailableQuery();
  const rungs = await readRungCosmetics(dbWrite);
  for (const { rung, at, cosmetic, matches } of rungs) {
    if (!cosmetic) {
      if (now >= START)
        logToAxiom({
          type: 'warning',
          name: matches ? 'tree-farm-rung-ambiguous' : 'tree-farm-rung-missing',
          payload: { rung: rung.id, cosmeticName: rung.cosmeticName, matches },
        });
      break;
    }
    // Opened before, or closed by hand (availableEnd moved to the past, which keeps it closed). A
    // rung still holding the exact legacy text gets the current rule, which claim notices already
    // read; any other text, a hand edit included, is left alone.
    if (hasOpened(cosmetic, now)) {
      if (cosmetic.availableQuery === legacy) {
        const rewritten = await dbWrite.$executeRaw`
          UPDATE "Cosmetic" SET "availableQuery" = ${query}
          WHERE id = ${cosmetic.id} AND source = 'Claim' AND "availableQuery" = ${legacy}
        `;
        if (rewritten) requeried.push(cosmetic.id);
      }
      continue;
    }
    if (cosmetic.availableStart) break; // Scheduled by hand for later: it opens itself then.
    if (at === null || treesShipped < at) break;
    const updated = await dbWrite.$executeRaw`
      UPDATE "Cosmetic"
      SET "availableStart" = now(), "availableEnd" = ${claimEnd(cosmetic)},
          "availableQuery" = ${query}
      WHERE id = ${cosmetic.id} AND source = 'Claim' AND "availableStart" IS NULL
    `;
    if (!updated) break;
    opened.push(cosmetic.id);
    logToAxiom({
      type: 'info',
      name: 'tree-farm-rung-opened',
      payload: { rung: rung.id, cosmeticId: cosmetic.id, treesShipped, at },
    });
  }
  if (opened.length) await cosmeticCache.refresh(opened);
  // The milestones page reads each rung's query from the rung cache.
  if (requeried.length) await refreshRungCache();
  if (await paceNextTarget(rungs, opened, now)) onPaced?.();
  return opened;
}

/**
 * Sets the next rung's target from the shipping pace once a rung has opened (this run or by hand),
 * unless one is stored; a moderator's is never replaced. Rungs opened together pace only the one
 * after the last.
 */
async function paceNextTarget(snapshot: Rung[], openedIds: number[], now: Date) {
  if (now >= TREE_FARM_2026_ENDS_AT) return false;
  const isOpen = (r: Rung) =>
    (!!r.cosmetic && openedIds.includes(r.cosmetic.id)) || hasOpened(r.cosmetic, now);
  // Decided on the snapshot first, so a run with nothing to pace makes no query.
  const candidate = snapshot.findIndex((r) => !isOpen(r));
  const c = snapshot[candidate];
  if (candidate <= 0 || c.stored || !c.cosmetic || c.cosmetic.availableStart) return false;

  const rungs = await readRungCosmetics(dbWrite);
  const index = nextRungIndex(rungs);
  const next = rungs[index];
  if (index <= 0 || next.stored || !next.cosmetic || next.cosmetic.availableStart) return false;

  const knobs = await getPaceKnobs();
  // Primary count; the board's copy can lag.
  const [count] = await dbWrite.$queryRaw<{ shipped: number; recent: number }[]>(
    treesShippedPaceSql(paceWindowStart(now, knobs.windowHours))
  );
  const [prevTarget = 0, prevPrevTarget = 0] = rungs
    .slice(0, index)
    .flatMap((r) => (r.at === null ? [] : [r.at]))
    .reverse();
  const inputs = {
    shipped: count?.shipped ?? 0,
    shippedInWindow: count?.recent ?? 0,
    hoursSinceStart: hoursSinceTreeFarmStart(now),
    now,
    rungsRemaining: rungs.length - index,
    prevTarget,
    prevPrevTarget,
  };
  const result = computeNextMilestoneTarget(inputs, knobs);
  if (!result) return false;
  try {
    const written = await applyMilestoneTarget(rungs, next.rung.id, result.at, {
      onlyIfUnset: true,
    });
    if (!written) return false;
    logToAxiom({
      type: 'info',
      name: 'tree-farm-target-auto-set',
      payload: { rung: next.rung.id, ...inputs, ...result, knobs },
    });
    return true;
  } catch (e) {
    // The guard refused (e.g. trees shipped past the target since our count); the next run tries again.
    logToAxiom({
      type: 'warning',
      name: 'tree-farm-target-auto-refused',
      payload: { rung: next.rung.id, ...inputs, ...result, knobs },
      error: safeError(e),
    });
  }
  return false;
}

/**
 * The one write path for a target, with its guards: only the next unopened rung, above the last
 * target set, and above the live count unless `allowImmediateOpen`. With `onlyIfUnset` it writes
 * only if the rung has no stored target at the moment of the write, and says whether it did.
 */
async function applyMilestoneTarget(
  rungs: Rung[],
  rungId: TreeFarmRungId,
  at: number,
  { allowImmediateOpen = false, onlyIfUnset = false } = {}
) {
  const index = rungs.findIndex((r) => r.rung.id === rungId);
  const next = nextRungIndex(rungs);
  if (next === -1) throw throwBadRequestError('Every milestone has already unlocked.');
  if (index !== next)
    throw throwBadRequestError(
      `Only the next milestone can be set: "${rungs[next].rung.id}", not "${rungId}".`
    );
  // The last target set before this rung; an opened rung without one is skipped (validTargets).
  const prevAt = rungs.slice(0, index).findLast((r) => r.at !== null)?.at ?? 0;
  if (at <= prevAt)
    throw throwBadRequestError(`The target must be above the previous milestone's ${prevAt}.`);
  if (!allowImmediateOpen) {
    // The live count from the primary, not the board's copy, which can be minutes behind. The
    // launch count, never the preview's: rungs open only on trees shipped since the start.
    const [count] = await dbWrite.$queryRaw<{ shipped: number }[]>(treesShippedSql(false));
    const treesShipped = count?.shipped ?? 0;
    if (at <= treesShipped)
      throw throwBadRequestError(
        `${treesShipped} trees have already shipped, so ${at} would unlock "${rungId}" on the next board run. Pass allowImmediateOpen to do that.`
      );
  }

  const written = await dbWrite.$executeRaw`
    INSERT INTO "KeyValue" (key, value)
    VALUES (${MILESTONE_TARGETS_KEY}, jsonb_build_object(${rungId}::text, ${at}::int))
    ON CONFLICT (key) DO UPDATE SET value = CASE
      WHEN jsonb_typeof("KeyValue".value) = 'object' THEN "KeyValue".value || EXCLUDED.value
      ELSE EXCLUDED.value END
    WHERE NOT ${onlyIfUnset}
      OR jsonb_typeof("KeyValue".value) <> 'object'
      OR coalesce("KeyValue".value -> ${rungId}::text, 'null') = 'null'
  `;
  return written > 0;
}

/**
 * Sets the next rung's target. Only the next unopened rung: setting a later one early would let a
 * read or a reply reveal it. A target at or below the current count opens the rung on the job's next
 * run (every 2 minutes once the event is public), so it needs `allowImmediateOpen`.
 */
export async function setTreeFarmMilestoneTarget(
  {
    rung: rungId,
    at,
    allowImmediateOpen = false,
    moderatorId,
  }: {
    rung: TreeFarmRungId;
    at: number;
    allowImmediateOpen?: boolean;
    moderatorId: number;
  },
  send: typeof sendLineChanged = sendLineChanged
) {
  const rungs = await readRungCosmetics(dbWrite);
  await applyMilestoneTarget(rungs, rungId, at, { allowImmediateOpen });
  logToAxiom({
    type: 'info',
    name: 'tree-farm-target-set',
    payload: {
      rung: rungId,
      at,
      previous: rungs.find((r) => r.rung.id === rungId)?.at ?? null,
      moderatorId,
      allowImmediateOpen,
    },
  });
  // Refresh before the push so the re-read sees the change.
  await refreshRungCache();
  send(null, true, []);
  return getTreeFarmGoal();
}

const treeFarmGates = {
  machineryOn: async () => !!(await getFeatureFlagsAsync({})).treeFarm2026Line,
  launched: isTreeFarmLaunched,
};

async function openRungs(
  treesShipped: number,
  now: Date,
  launched: () => Promise<boolean>,
  send: typeof sendLineChanged
) {
  // Never on a preview count: a rung makes cosmetics claimable, and the preview reset cannot un-claim them.
  // Launched means treeFarm2026 fully on: a no-user Flipt evaluation never matches the tester segment.
  if (isTreeFarmPreview(now) || !(await launched())) return [];
  let paced = false;
  const opened = await openReachedRungs(treesShipped, now, () => (paced = true));
  // Refresh before the push so the re-read sees the change.
  if (opened.length || paced) {
    await refreshRungCache();
    send(treesShipped, true, []);
  }
  return opened;
}

/**
 * Opens the rung a ship's count has reached. Reads the cached rungs, so a count short of the next
 * target costs no query.
 */
export async function openRungsIfReached(
  treesShipped: number,
  now = new Date(),
  { launched = isTreeFarmLaunched, send = sendLineChanged } = {}
) {
  const rungs = await getRungCosmetics();
  const next = rungs[nextRungIndex(rungs)];
  if (!next || next.at === null || treesShipped < next.at) return [];
  return openRungs(treesShipped, now, launched, send);
}

export async function refreshTreeFarmBoards(
  now = new Date(),
  gates = treeFarmGates,
  send: typeof sendLineChanged = sendLineChanged
) {
  if (now < TREE_FARM_2026_PREVIEW_FROM || now >= TREE_FARM_CLAIM_END)
    return { skipped: 'outside window' };
  if (!(await gates.machineryOn())) return { skipped: 'machinery off' };

  const started = Date.now();
  const preview = isTreeFarmPreview(now);
  const { treesShipped, pace, rows } = await readCounts(preview, now);
  await writeBoards(rows, treesShipped, pace, preview, now);
  const owned = await readOwnedRows().catch((e) => {
    logToAxiom({ type: 'error', name: 'tree-farm-owned-board', error: safeError(e) });
    return null;
  });
  // Before the rungs, so a rung failure cannot leave the roster to expire.
  await writeRosterBoards(rows, owned ?? (await lastOwnedRows(rows)));
  const opened = await openRungs(treesShipped, now, gates.launched, send);
  const owners = owned?.length ?? null;
  const ms = Date.now() - started;
  if (ms > 30_000) logToAxiom({ type: 'warning', name: 'tree-farm-boards-slow', payload: { ms } });
  return { treesShipped, players: rows.length, owners, opened, ms };
}

type Degraded = { onDegraded?: () => void };

async function readOrEmpty<T>(name: string, empty: T, read: () => Promise<T>, opts: Degraded) {
  try {
    return await read();
  } catch (e) {
    logToAxiom({ type: 'error', name, error: safeError(e) });
    opts.onDegraded?.();
    return empty;
  }
}

/** No rows unless the viewer is opted in. */
export async function getTreeFarmLeaderboard({
  board,
  limit = 10,
  viewerId,
  onDegraded,
}: { board: TreeFarmBoard; limit?: number; viewerId?: number } & Degraded) {
  if (!viewerId) return { updatedAt: null, rows: [] };
  const key = boardKeys()[board];
  const take = Math.min(Math.max(limit, 1), BOARD_LIMIT);
  const { entries, updatedAt } = await readOrEmpty(
    'tree-farm-leaderboard-read',
    { entries: [] as { score: number; value: string }[], updatedAt: null as Date | null },
    async () => {
      const [entries, goal] = await Promise.all([
        redis.zRangeWithScores(key, 0, take - 1, { REV: true }),
        readGoalRecord(),
      ]);
      if (goal?.stale) return { entries: [], updatedAt: null };
      return { entries, updatedAt: goal ? new Date(goal.updatedAt) : null };
    },
    { onDegraded }
  );
  if (!updatedAt) onDegraded?.();

  // Empty on failure: an unread opt-in lists nobody, not everybody.
  const listed = await readOrEmpty(
    'tree-farm-leaderboard-listed',
    new Set<number>(),
    () => listedOnRoster([viewerId, ...entries.map((entry) => Number(entry.value))]),
    { onDegraded }
  );
  if (!listed.has(viewerId)) return { updatedAt, rows: [] };
  const shown = entries.filter((entry) => listed.has(Number(entry.value)));
  const userIds = shown.map((entry) => Number(entry.value));
  const [userMap, ornaments] = await Promise.all([
    readOrEmpty(
      'tree-farm-leaderboard-users',
      new Map() as Awaited<ReturnType<typeof getEventUserMap>>,
      () => getEventUserMap(userIds),
      { onDegraded }
    ),
    readOrEmpty(
      'tree-farm-leaderboard-ornaments',
      new Map() as Awaited<ReturnType<typeof getShowcaseOrnaments>>,
      () => getShowcaseOrnaments(userIds),
      { onDegraded }
    ),
  ]);
  // Dense rank: equal counts share a rank and the next distinct count takes the next one (1, 2, 2, 3).
  let rank = 0;
  return {
    updatedAt,
    rows: shown.map((entry, index) => {
      if (index === 0 || entry.score !== shown[index - 1].score) rank += 1;
      const userId = Number(entry.value);
      return {
        rank,
        count: entry.score,
        user: userMap.get(userId) ?? null,
        ornament: ornaments.get(userId) ?? null,
      };
    }),
  };
}

/** One page of the roster, best first, from the job's Redis boards. No rows unless the viewer is opted in. */
export async function getTreeFarmRoster({
  sort,
  cursor = 0,
  limit = 24,
  viewerId,
  onDegraded,
}: { sort: TreeFarmRosterSort; cursor?: number; limit?: number; viewerId?: number } & Degraded) {
  const hidden = { updatedAt: null, total: 0, nextCursor: null, items: [] };
  if (!viewerId) return hidden;
  const keys = rosterKeys();
  const take = Math.min(Math.max(limit, 1), ROSTER_PAGE_MAX);
  const page = await readOrEmpty(
    'tree-farm-roster-read',
    {
      entries: [] as { score: number; value: string }[],
      total: 0,
      distinctAbove: 0,
      stats: ROSTER_STATS.map(() => [] as (number | null)[]),
      updatedAt: null as Date | null,
    },
    async () => {
      const [entries, total, goal] = await Promise.all([
        redis.zRangeWithScores(keys[sort], cursor, cursor + take - 1, { REV: true }),
        redis.zCard(keys[sort]),
        readGoalRecord(),
      ]);
      if (goal?.stale)
        return {
          entries: [],
          total: 0,
          distinctAbove: 0,
          stats: ROSTER_STATS.map(() => [] as (number | null)[]),
          updatedAt: null,
        };
      const members = entries.map((entry) => entry.value);
      const [above, ...stats] = await Promise.all([
        // Only a later page has players above it; at most ROSTER_CURSOR_MAX of them.
        cursor > 0 && entries.length
          ? redis.zRangeWithScores(keys[sort], '+inf', `(${entries[0].score}`, {
              BY: 'SCORE',
              REV: true,
            })
          : [],
        ...ROSTER_STATS.map((stat) =>
          members.length ? redis.zmScore(keys[stat], members) : Promise.resolve([])
        ),
      ]);
      return {
        entries,
        total,
        distinctAbove: new Set(above.map((entry) => entry.score)).size,
        stats,
        updatedAt: goal ? (new Date(goal.updatedAt) as Date | null) : null,
      };
    },
    { onDegraded }
  );
  if (!page.updatedAt) onDegraded?.();

  // Empty on failure: an unread opt-in lists nobody, not everybody.
  const listed = await readOrEmpty(
    'tree-farm-roster-listed',
    new Set<number>(),
    () => listedOnRoster([viewerId, ...page.entries.map((entry) => Number(entry.value))]),
    { onDegraded }
  );
  if (!listed.has(viewerId)) return hidden;
  const userIds = page.entries.map((entry) => Number(entry.value)).filter((id) => listed.has(id));
  const shelfRead = getOwnedOrnaments(userIds);
  const [userMap, showcase, shelves] = await Promise.all([
    readOrEmpty(
      'tree-farm-roster-users',
      new Map() as Awaited<ReturnType<typeof getEventUserMap>>,
      () => getEventUserMap(userIds),
      { onDegraded }
    ),
    readOrEmpty(
      'tree-farm-roster-showcase',
      new Map() as Awaited<ReturnType<typeof getShowcaseOrnaments>>,
      () => getShowcaseOrnaments(userIds, shelfRead),
      { onDegraded }
    ),
    readOrEmpty(
      'tree-farm-roster-shelves',
      new Map() as Awaited<ReturnType<typeof getOwnedOrnaments>>,
      () => shelfRead,
      { onDegraded }
    ),
  ]);
  const [owned, ornaments, trees] = page.stats;
  // Dense rank: the first row from the distinct counts above it, then one more per new count.
  let rank = page.distinctAbove;
  const next = cursor + page.entries.length;
  return {
    updatedAt: page.updatedAt,
    total: page.total,
    nextCursor: next > cursor && next < page.total && next <= ROSTER_CURSOR_MAX ? next : null,
    items: page.entries
      .map((entry, index) => {
        if (index === 0 || entry.score !== page.entries[index - 1].score) rank += 1;
        const userId = Number(entry.value);
        return {
          rank,
          userId,
          user: userMap.get(userId) ?? null,
          showcase: showcase.get(userId) ?? null,
          owned: owned[index] ?? 0,
          ornaments: ornaments[index] ?? 0,
          trees: trees[index] ?? 0,
          shelf: shelves.get(userId) ?? [],
        };
      })
      .filter((item) => listed.has(item.userId)),
  };
}

/**
 * Of `userIds`, those opted in now, read from the primary: a board written by a job run that began
 * before an opt-out, or from a lagging replica, can still hold them.
 */
async function listedOnRoster(userIds: number[]) {
  if (!userIds.length) return new Set<number>();
  const rows = await dbWrite.$queryRaw<{ id: number }[]>`
    SELECT u.id FROM "User" u WHERE u.id = ANY(${userIds}::int[]) AND ${rosterOptedIn()}
  `;
  return new Set(rows.map((row) => row.id));
}

/** Each user's Tree Farm ornaments, oldest first, without the ones every shelf hides. */
export async function getOwnedOrnaments(userIds: number[]) {
  const shelves = new Map<number, TreeFarmShowcaseOrnament[]>();
  if (!userIds.length) return shelves;
  const rows = await dbRead.$queryRaw<
    { userId: number; cosmeticId: number; name: string; url: string | null }[]
  >`
    SELECT uc."userId", c.id AS "cosmeticId", c.name, c.data ->> 'url' AS url
    FROM "UserCosmetic" uc
    JOIN "Cosmetic" c ON c.id = uc."cosmeticId"
    WHERE uc."userId" = ANY(${userIds}::int[])
      AND ${stickerOrnamentEverSql()}
    GROUP BY uc."userId", c.id
    ORDER BY uc."userId", min(uc."obtainedAt"), c.id
  `;
  const hidden = new Set(await hiddenOrnamentIds([...new Set(rows.map((r) => r.cosmeticId))]));
  for (const { userId, cosmeticId, name, url } of rows) {
    if (!url || hidden.has(cosmeticId)) continue;
    shelves.set(userId, [...(shelves.get(userId) ?? []), { cosmeticId, name, url }]);
  }
  return shelves;
}

/**
 * Each user's picked showcase ornament that they still hold (`cosmeticId`), or `off` when they
 * switched the showcase off. Users with neither are left out.
 */
export const showcasePicksSql = (userIds: number[]) => {
  const pick = Prisma.sql`(u.settings -> ${SHOWCASE_SETTING} ->> ${EVENT})`;
  return Prisma.sql`
    SELECT u.id AS "userId", c.id AS "cosmeticId", ${pick} IS NOT DISTINCT FROM ${SHOWCASE_OFF} AS off
    FROM "User" u
    -- Guard the cast: one user's non-numeric or out-of-int-range pick would otherwise fail the whole query.
    LEFT JOIN "Cosmetic" c
      ON c.id = CASE WHEN ${pick} ~ '^[0-9]{1,9}$' THEN (${pick})::int END
      AND ${stickerOrnamentEverSql()}
      AND EXISTS (
        SELECT 1 FROM "UserCosmetic" uc WHERE uc."userId" = u.id AND uc."cosmeticId" = c.id
      )
    WHERE u.id = ANY(${userIds}::int[])
      AND (c.id IS NOT NULL OR ${pick} = ${SHOWCASE_OFF})
  `;
};

export type TreeFarmShowcaseOrnament = { cosmeticId: number; name: string; url: string };

/**
 * Each user's showcase ornament: their pick in User.settings, only while they still hold it, and
 * never one withheld from the shop or rated off the trees. With no such pick, the first ornament on
 * their shelf (the earliest obtained that every shelf shows), even when they switched it off; with
 * none owned, the one they hung most. Pass `shelves` when already reading them.
 */
export async function getShowcaseOrnaments(
  userIds: number[],
  shelves: Promise<Map<number, TreeFarmShowcaseOrnament[]>> = getOwnedOrnaments(userIds)
) {
  if (!userIds.length) return new Map<number, TreeFarmShowcaseOrnament>();
  const [rows, owned] = await Promise.all([
    dbRead.$queryRaw<ShowcasePickRow[]>(showcasePicksSql(userIds)),
    shelves,
  ]);
  const ids = [...new Set(rows.flatMap((r) => (r.cosmeticId === null ? [] : [r.cosmeticId])))];
  const { cosmetics, withheld } = ids.length
    ? await loadOrnamentRules(ids)
    : { cosmetics: {}, withheld: new Set<number>() };
  const shown = boardShowcases(userIds, rows, cosmetics, withheld, owned);
  const unshown = userIds.filter((id) => !shown.has(id));
  for (const [userId, ornament] of await getMostHungOrnaments(unshown)) shown.set(userId, ornament);
  return shown;
}

/** Ignores the showcase off switch on purpose: the pick, else the first owned ornament not withheld. */
export function boardShowcases(
  userIds: number[],
  rows: ShowcasePickRow[],
  cosmetics: Record<number, OrnamentLookup | undefined>,
  withheld: Set<number>,
  shelves: Map<number, TreeFarmShowcaseOrnament[]>
) {
  const picks = rows.filter((r): r is ShowcasePick => r.cosmeticId !== null);
  return withDefaultShowcase(userIds, shownOrnaments(picks, cosmetics, withheld), shelves);
}

export const mostHungOrnamentsSql = (userIds: number[]) => Prisma.sql`
    SELECT h."userId", c.id AS "cosmeticId", c.name, c.data ->> 'url' AS url
    FROM (
      SELECT p."placerId" AS "userId", (p.data ->> 'cosmeticId')::int AS "cosmeticId",
             count(*) AS hung, max(p."createdAt") AS "lastHung"
      FROM "Placement" p
      WHERE p."placerId" = ANY(${userIds}::int[]) AND p.status = 'approved'
        AND p.surface = 'sticker' AND p."targetType" = 'image' AND p.data ->> 'event' = ${EVENT}
        AND p.data ->> 'cosmeticId' ~ '^[0-9]{1,9}$'
      GROUP BY 1, 2
    ) h
    JOIN "Cosmetic" c ON c.id = h."cosmeticId" AND ${stickerOrnamentEverSql()}
    ORDER BY h."userId", h.hung DESC, h."lastHung" DESC
  `;

/** Fallback for players with an empty shelf; skips ornaments every shelf hides. */
export async function getMostHungOrnaments(userIds: number[]) {
  const shown = new Map<number, TreeFarmShowcaseOrnament>();
  if (!userIds.length) return shown;
  const rows = await dbRead.$queryRaw<
    { userId: number; cosmeticId: number; name: string; url: string | null }[]
  >(mostHungOrnamentsSql(userIds));
  const hidden = new Set(await hiddenOrnamentIds([...new Set(rows.map((r) => r.cosmeticId))]));
  for (const { userId, cosmeticId, name, url } of rows) {
    if (shown.has(userId) || !url || hidden.has(cosmeticId)) continue;
    shown.set(userId, { cosmeticId, name, url });
  }
  return shown;
}

export function withDefaultShowcase(
  userIds: number[],
  shown: Map<number, TreeFarmShowcaseOrnament>,
  shelves: Map<number, TreeFarmShowcaseOrnament[]>
) {
  for (const userId of userIds) {
    const first = shelves.get(userId)?.[0];
    if (!shown.has(userId) && first) shown.set(userId, first);
  }
  return shown;
}

type ShowcasePick = { userId: number; cosmeticId: number; off?: boolean };
type ShowcasePickRow = ShowcasePick | { userId: number; cosmeticId: null; off: true };
export function shownOrnaments(
  picks: ShowcasePick[],
  cosmetics: Record<number, OrnamentLookup | undefined>,
  withheld: Set<number>
) {
  const shown = new Map<number, TreeFarmShowcaseOrnament>();
  for (const { userId, cosmeticId } of picks) {
    const cosmetic = cosmetics[cosmeticId];
    const url = (cosmetic?.data as { url?: unknown } | null)?.url;
    if (!cosmetic || typeof url !== 'string') continue;
    if (isOrnamentHidden(cosmeticId, cosmetics, withheld)) continue;
    shown.set(userId, { cosmeticId, name: cosmetic.name, url });
  }
  return shown;
}

async function myRank(key: string, userId: number) {
  const score = await redis.zScore(key, String(userId));
  if (score == null) return { rank: null, count: 0 };
  const above = await redis.zCount(key, `(${score}`, '+inf');
  return { rank: above + 1, count: score };
}

/**
 * Lists or unlists the caller on the roster. The setting is the record; the next board refresh
 * lists them. Unlisting also removes them from the roster and top-10 boards immediately.
 */
export async function setTreeFarmRosterOptIn(userId: number, optIn: boolean) {
  await patchUserSettings(userId, {
    mergeInto: { [ROSTER_SETTING]: { [EVENT]: optIn } },
    location: 'tree-farm:setRosterOptIn',
  });
  if (!optIn) {
    const value = String(userId);
    const { ornaments, trees } = boardKeys();
    const keys = [...Object.values(rosterKeys()), ornaments, trees];
    await Promise.all(keys.map((key) => redis.zRem(key, value)));
  }
  return { optedIn: optIn };
}

export async function getMyTreeFarmRosterOptIn(userId: number) {
  const settings = await getUserSettings(userId);
  return { optedIn: settings[ROSTER_SETTING]?.[EVENT] === true };
}

export async function getMyTreeFarmRanks(userId: number) {
  const keys = boardKeys();
  const none = { rank: null, count: 0 };
  return readOrEmpty(
    'tree-farm-ranks-read',
    { ornaments: none, trees: none } as {
      ornaments: { rank: number | null; count: number };
      trees: { rank: number | null; count: number };
    },
    async () => {
      if (!(await listedOnRoster([userId])).has(userId)) return { ornaments: none, trees: none };
      if ((await readGoalRecord())?.stale) return { ornaments: none, trees: none };
      const [ornaments, trees] = await Promise.all([
        myRank(keys.ornaments, userId),
        myRank(keys.trees, userId),
      ]);
      return { ornaments, trees };
    },
    {}
  );
}

export async function getTreeFarmGoal({ onDegraded }: Degraded = {}) {
  const record = await readOrEmpty<GoalRecord | null>(
    'tree-farm-goal-read',
    null,
    async () => {
      const goal = await readGoalRecord();
      return goal && !goal.stale ? goal : null;
    },
    { onDegraded }
  );
  const treesShipped = record?.treesShipped ?? null;
  if (treesShipped == null) onDegraded?.();

  const all = await getRungCosmetics();
  const rungs = revealedRungs(all);
  const ids = rungs.flatMap(({ cosmetic }) => (cosmetic ? [cosmetic.id] : []));
  const cosmetics = ids.length ? await cosmeticCache.fetch(ids) : {};
  return {
    treesShipped: treesShipped ?? 0,
    pace:
      record?.pace && record.pace.hours > 0
        ? { ...record.pace, asOf: new Date(record.updatedAt) }
        : null,
    /** Later rungs: no target or art, so the cosmetic id (in claimUrl) stays hidden too. */
    lockedMilestones: all.slice(rungs.length).map(({ rung, cosmetic }) => ({
      id: rung.id,
      name: rung.cosmeticName,
      type: cosmetic?.type ?? null,
    })),
    claimsCloseAt: TREE_FARM_CLAIM_END,
    /** Opened rungs and the next one; the next one's `at` is null until its target is set. */
    milestones: rungs.map(({ rung, at, cosmetic }) => {
      const lookup = cosmetic ? cosmetics[cosmetic.id] : undefined;
      return {
        id: rung.id,
        at,
        reached: hasOpened(cosmetic),
        claimUrl: cosmetic ? `/claim/cosmetic/${cosmetic.id}` : null,
        // Opened: its stored end. Not yet: the end openReachedRungs will stamp, whatever the row holds now.
        claimsCloseAt: !cosmetic
          ? TREE_FARM_CLAIM_END
          : hasOpened(cosmetic)
          ? cosmetic.availableEnd ?? claimEnd(cosmetic)
          : claimEnd(cosmetic),
        cosmetic: lookup
          ? { id: lookup.id, name: lookup.name, type: lookup.type, data: lookup.data }
          : null,
      };
    }),
  };
}

/**
 * Per rung: can this user claim it now, and have they already. Runs each open rung's own stored
 * `availableQuery` and window, exactly as isCosmeticAvailable does, so the page and the claim agree
 * even if the query text changes after a rung opened.
 */
export async function getMyTreeFarmMilestones(userId: number) {
  const rungs = revealedRungs(await getRungCosmetics());
  const ids = rungs.flatMap(({ cosmetic }) => (cosmetic ? [cosmetic.id] : []));
  const readOwned = () =>
    // primary: read-your-write after a claim; the replica can still say unclaimed.
    dbWrite.userCosmetic.findMany({
      where: { userId, cosmeticId: { in: ids } },
      select: { cosmeticId: true },
    });
  const owned = ids.length ? await readOwned() : [];
  const ownedIds = new Set(owned.map((row) => row.cosmeticId));
  const queryAnswers = new Map<string, Promise<boolean>>();
  const passes = (query: string | null) => {
    if (!query) return Promise.resolve(true);
    let answer = queryAnswers.get(query);
    if (!answer) {
      answer = cosmeticQueryPasses(query, userId);
      queryAnswers.set(query, answer);
    }
    return answer;
  };
  return Promise.all(
    rungs.map(async ({ rung, cosmetic }) => {
      const reason: TreeFarmMilestoneReason =
        !cosmetic || !hasOpened(cosmetic)
          ? 'locked'
          : ownedIds.has(cosmetic.id)
          ? 'claimed'
          : !isCosmeticWindowOpen(cosmetic)
          ? 'closed'
          : !(await passes(cosmetic.availableQuery))
          ? 'not-eligible'
          : 'claimable';
      return {
        id: rung.id,
        cosmeticId: cosmetic?.id ?? null,
        claimed: reason === 'claimed',
        claimable: reason === 'claimable',
        reason,
      };
    })
  );
}
