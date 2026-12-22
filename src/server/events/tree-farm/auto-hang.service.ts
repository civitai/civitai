import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { Tracker } from '~/server/clickhouse/tracker';
import { dbWrite } from '~/server/db/client';
import { hiddenOrnamentIds } from '~/server/events/tree-farm/boards.service';
import {
  treeImagePasses,
  treeImagesPassing,
  treeNumberSql,
} from '~/server/events/tree-farm/line.service';
import {
  AUTO_HUNG_KEY,
  ornamentOnImageSql,
  stickerOrnamentSql,
  ORNAMENT_RECHARGE_MS,
  utcDayStartSql,
} from '~/server/events/tree-farm/ornament-row';
import { getOrnamentScale } from '~/server/events/tree-farm/ornament-scale';
import { treeFarmHangerSql } from '~/server/events/tree-farm/player';
import {
  getMyTreeFarm,
  hangRefusalCode,
  isTreeLineOn,
  placeOrnament,
  type HangRefusalCode,
} from '~/server/events/tree-farm/tree-farm.service';
import { hourField } from '~/server/events/tree-farm/trees-per-hour';
import { getAutoHangKnobs, type AutoHangKnobs } from '~/server/events/tree-farm/tuning';
import { logToAxiom, safeError } from '~/server/logging/client';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { mergedCosmeticDataSql } from '~/server/services/cosmetic.service';
import { getFeatureFlagsLazy } from '~/server/services/feature-flags.service';
import { sendHungOrnament } from '~/server/services/sticker-placement.service';
import { isMemberTier } from '~/server/services/subscriptions.service';
import { patchUserSettings } from '~/server/services/user.service';
import { throwAuthorizationError, throwBadRequestError } from '~/server/utils/errorHandling';
import { OnboardingSteps } from '~/server/common/enums';
import {
  AUTO_HANG_OPT_OUT_KEY,
  AUTO_HANG_SETTING,
  TREE_CAPACITY,
  TREE_FARM_2026_ENDS_AT,
  TREE_FARM_2026_EVENT,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';
import { parseStickerContentScale } from '~/shared/utils/sticker-anchor';
import { scaleForContent } from '~/shared/utils/sticker-placement';
import { pickAutoHangSpot, type TreeSpot } from '~/shared/utils/tree-farm-spot';

const EVENT = TREE_FARM_2026_EVENT;

/** More ornaments than this and Civchan is free to anyone; at or below it, members only. */
export const AUTO_HANG_FREE_ABOVE = 10;

/**
 * The opted-in predicate over the User row `u`. Literal, and bare, on purpose: it must be the text of
 * the partial index `User_treeFarmAutoHang_idx`, or the planner cannot use it and scans User. A
 * coalesce() around it, as rosterOptedInSql has, or a bound parameter for a key, loses the index.
 */
export const autoHangOnSql = (u: Prisma.Sql = Prisma.raw('u')) =>
  Prisma.sql`((${u}.settings -> ${Prisma.raw(`'${AUTO_HANG_SETTING}'`)}) ->> ${Prisma.raw(
    `'${EVENT}'`
  )}) = 'true'`;

/** The machinery switch, read with no user. Off stops the job and refuses "on"; never "off". */
export const isAutoHangRunOn = () => !!getFeatureFlagsLazy({}).treeFarm2026AutoHangRun;

// Mirrors guardedProcedure's onboarding and email checks (mute is in treeFarmHangerSql), so the job
// applies them to the stored row on every tick.
const onboardedSql = Prisma.sql`(u.onboarding & ${OnboardingSteps.Buzz}) <> 0`;
const emailVerifiedSql = Prisma.sql`(u."emailVerified" IS NOT NULL
  OR (u.meta ->> 'emailVerificationRequired') IS DISTINCT FROM 'true')`;

export type AutoHangEligibility = { eligible: boolean; ornaments: number; member: boolean };
/** The membership lookup crosses to the auth hub; tests pass their own. */
type IsMember = (userId: number) => Promise<boolean>;

const MEMBER_LOOKUPS_AT_ONCE = 8;

/**
 * Who may have Civchan: a Tree Farm player, onboarded and email verified, with more than
 * AUTO_HANG_FREE_ABOVE ornaments, or a member. Members are looked up only for players at or below
 * the count, so most need no lookup.
 */
export async function getAutoHangEligibility(userIds: number[], isMember: IsMember = isMemberTier) {
  const out = new Map<number, AutoHangEligibility>();
  if (!userIds.length) return out;
  const rows = await dbWrite.$queryRaw<{ id: number; player: boolean; ornaments: number }[]>`
    SELECT u.id,
      (${treeFarmHangerSql()} AND ${onboardedSql} AND ${emailVerifiedSql}) AS player,
      (SELECT count(DISTINCT uc."cosmeticId")::int FROM "UserCosmetic" uc
       JOIN "Cosmetic" c ON c.id = uc."cosmeticId"
       WHERE uc."userId" = u.id AND ${stickerOrnamentSql()}) AS ornaments
    FROM "User" u
    WHERE u.id = ANY(${userIds}::int[])
  `;
  const needMember = rows.filter((r) => r.player && r.ornaments <= AUTO_HANG_FREE_ABOVE);
  const members = new Set<number>();
  for (let i = 0; i < needMember.length; i += MEMBER_LOOKUPS_AT_ONCE) {
    const chunk = needMember.slice(i, i + MEMBER_LOOKUPS_AT_ONCE);
    const found = await Promise.all(chunk.map((r) => isMember(r.id).catch(() => false)));
    chunk.forEach((r, j) => found[j] && members.add(r.id));
  }
  for (const r of rows) {
    const member = members.has(r.id);
    out.set(r.id, {
      eligible: r.player && (r.ornaments > AUTO_HANG_FREE_ABOVE || member),
      ornaments: r.ornaments,
      member,
    });
  }
  return out;
}

/**
 * Turning Civchan on, for all ornaments or one, needs every one of these. Turning her off needs none,
 * so a player can always stop her.
 */
export async function assertCanTurnOnAutoHang(
  userId: number,
  uiFlagOn: boolean,
  isMember?: IsMember
) {
  if (!uiFlagOn || !isAutoHangRunOn())
    throw throwAuthorizationError('Civchan is not available yet');
  const e = (await getAutoHangEligibility([userId], isMember)).get(userId);
  if (!e?.eligible) throw throwAuthorizationError("Civchan can't hang for you right now");
}

const trackToggle = (userId: number, cosmeticId: number, on: boolean) =>
  new Tracker()
    .treeFarmAutoHang([
      {
        tick: '',
        userId,
        cosmeticId,
        kind: 'toggle',
        code: on ? 'on' : 'off',
        treeId: 0,
        placementId: 0,
      },
    ])
    .catch(() => null);

/** The master switch. Writes only the setting: per-ornament opt-outs survive off and on again. */
export async function setAutoHang(userId: number, on: boolean) {
  await patchUserSettings(userId, {
    mergeInto: { [AUTO_HANG_SETTING]: { [EVENT]: on } },
    location: 'tree-farm:setAutoHang',
  });
  await clearAutoHangSkip(userId);
  await trackToggle(userId, 0, on);
  return { on };
}

/** One ornament in or out of Civchan's hands, on every row the player holds it by. */
export async function setOrnamentAutoHang(userId: number, cosmeticId: number, on: boolean) {
  const data = on
    ? mergedCosmeticDataSql(Prisma.raw('uc.data'), {}, [AUTO_HANG_OPT_OUT_KEY])
    : mergedCosmeticDataSql(Prisma.raw('uc.data'), { [AUTO_HANG_OPT_OUT_KEY]: false }, []);
  const updated = await dbWrite.$executeRaw`
    UPDATE "UserCosmetic" uc SET data = ${data}
    FROM "Cosmetic" c
    WHERE uc."userId" = ${userId} AND uc."cosmeticId" = ${cosmeticId}
      AND c.id = uc."cosmeticId" AND ${stickerOrnamentSql()}
  `;
  if (!updated) throwBadRequestError("You don't have that ornament");
  await clearAutoHangSkip(userId);
  await trackToggle(userId, cosmeticId, on);
  return { cosmeticId, on };
}

/** Civchan's hangs today for `placer` (a `p.`-aliased Placement): her count, her budget and her list all read this. */
const civchanHungTodaySql = (placer: Prisma.Sql) => Prisma.sql`
  p."placerId" = ${placer} AND p.free = true AND p."createdAt" >= ${utcDayStartSql}
    AND p.data ->> 'event' = ${EVENT} AND p.data ->> ${AUTO_HUNG_KEY} = 'true'`;

/** The viewer's own state for the slice; read while the UI flag is on, or while they have her on. */
export async function getMyAutoHang(userId: number, isMember?: IsMember) {
  const [[row], eligibility] = await Promise.all([
    dbWrite.$queryRaw<{ on: boolean; hungToday: number }[]>`
      SELECT ${autoHangOnSql()} IS TRUE AS on,
        (SELECT count(*)::int FROM "Placement" p
         WHERE ${civchanHungTodaySql(Prisma.raw('u.id'))}) AS "hungToday"
      FROM "User" u WHERE u.id = ${userId}
    `,
    getAutoHangEligibility([userId], isMember),
  ]);
  const e = eligibility.get(userId);
  return {
    on: !!row?.on,
    eligible: !!e?.eligible,
    member: !!e?.member,
    ornaments: e?.ornaments ?? 0,
    hungByCivchanToday: row?.hungToday ?? 0,
  };
}

/** The opted-out ornaments among the viewer's own, for the card toggles. */
export async function getMyAutoHangOptOuts(userId: number) {
  const rows = await dbWrite.$queryRaw<{ cosmeticId: number }[]>`
    SELECT DISTINCT uc."cosmeticId" FROM "UserCosmetic" uc
    WHERE uc."userId" = ${userId} AND uc.data ->> ${AUTO_HANG_OPT_OUT_KEY} = 'false'
  `;
  return new Set(rows.map((r) => r.cosmeticId));
}

/** Most rows the hung-today list reads. */
export const CIVCHAN_HANGS_LIST_MAX = 300;

export type CivchanHang = {
  placementId: number;
  cosmeticId: number;
  imageId: number;
  /** Null unless the tree is `line`, `full` or `shipped` and its image passes the tree rule (so null for `shipping`). */
  imageUrl: string | null;
  treeId: number | null;
  /**
   * `line`/`full` trees are drafts, seen only on the event page; `shipped` ones have an image page.
   * `shipping` is a shipped tree whose post is not yet published (or is Private): no image page yet.
   */
  treeStatus: string | null;
  treeNumber: number | null;
  removed: boolean;
};

/**
 * Where Civchan hung the viewer's ornaments today, newest first: the same predicate `hungToday` counts
 * by, so the list never disagrees with "I hung N". A hang taken off its tree since still used the day,
 * so it is listed with `removed`.
 */
export async function getMyCivchanHangsToday(userId: number): Promise<CivchanHang[]> {
  // primary: must agree with getMyAutoHang's count, which reads the primary.
  const rows = await dbWrite.$queryRaw<CivchanHang[]>`
    WITH h AS (
      SELECT p.id, p."targetId", p."createdAt", p.status, (p.data ->> 'cosmeticId')::int AS "cosmeticId"
      FROM "Placement" p
      WHERE ${civchanHungTodaySql(Prisma.sql`${userId}`)}
      ORDER BY p."createdAt" DESC, p.id DESC
      LIMIT ${CIVCHAN_HANGS_LIST_MAX}
    ),
    -- Numbered once per tree, not per hang: treeNumberSql counts the event's trees each time.
    n AS (
      SELECT t.id, t.status, t."imageId", ${treeNumberSql()} AS number,
        -- A shipped tree's image page opens only once its post is published, a step after the ship.
        EXISTS (SELECT 1 FROM "Post" po WHERE po.id = t."postId" AND po."publishedAt" <= now()
          AND po.availability <> 'Private') AS published
      FROM "EventTree" t
      WHERE t.event = ${EVENT} AND t."imageId" IN (SELECT DISTINCT "targetId" FROM h)
    )
    SELECT h.id AS "placementId", h."cosmeticId", h."targetId" AS "imageId", i.url AS "imageUrl",
      n.id AS "treeId", n.number AS "treeNumber",
      CASE WHEN n.status = 'shipped' AND NOT n.published THEN 'shipping' ELSE n.status END AS "treeStatus",
      h.status <> 'approved' AS removed
    FROM h
    LEFT JOIN "Image" i ON i.id = h."targetId"
    LEFT JOIN n ON n."imageId" = h."targetId"
    ORDER BY h."createdAt" DESC, h.id DESC
  `;
  // The same rule the line drops a moderated tree by; a tree that fails keeps its rows, not its picture.
  const shown = await treeImagesPassing([...new Set(rows.map((r) => r.imageId))]);
  return rows.map((r) =>
    shown.has(r.imageId) && ['line', 'full', 'shipped'].includes(r.treeStatus ?? '')
      ? r
      : { ...r, imageUrl: null }
  );
}

/**
 * getMyTreeFarm plus Civchan's state; `autoHang` is null while her UI flag is off for this user,
 * unless they have her on: the job does not read that flag, so they must keep the off switch.
 */
export async function getMyTreeFarmWithAutoHang(
  userId: number,
  uiFlagOn: boolean,
  isMember?: IsMember
) {
  const showSlice = uiFlagOn ? Promise.resolve(true) : isAutoHangOnFor(userId);
  const [mine, autoHang, optedOut] = await Promise.all([
    getMyTreeFarm(userId),
    showSlice.then((show) => (show ? getMyAutoHang(userId, isMember) : null)),
    showSlice.then((show) => (show ? getMyAutoHangOptOuts(userId) : null)),
  ]);
  return { ...mine, autoHang: autoHang && optedOut && { ...autoHang, optedOut: [...optedOut] } };
}

async function isAutoHangOnFor(userId: number) {
  const [row] = await dbWrite.$queryRaw<{ on: boolean }[]>`
    SELECT ${autoHangOnSql()} IS TRUE AS on FROM "User" u WHERE u.id = ${userId}
  `;
  return !!row?.on;
}

/** UTC hour -> bot hangs in it. Each tick also recounts the hour from Placement and takes the larger. */
export const autoHangsPerHourKey =
  `${REDIS_KEYS.EVENT.TREE_FARM_BOARDS}:{${EVENT}}:auto-hangs-per-hour` as const;
const PER_HOUR_TTL_S = 48 * 60 * 60;

/**
 * userId -> until (ms) for players a tick found unhangable (ineligible, or nothing due). Without it a
 * player who hung everything by hand has 0 bot hangs, so heads every tick's queue all day.
 */
export const autoHangSkipKey =
  `${REDIS_KEYS.EVENT.TREE_FARM_BOARDS}:{${EVENT}}:auto-hang-skip` as const;
const SKIP_TTL_S = 24 * 60 * 60;

/** Fails open: with Redis down nobody is skipped. */
async function readAutoHangSkips(nowMs: number) {
  try {
    const all = (await redis.hGetAll(autoHangSkipKey)) ?? {};
    const live = new Set<number>();
    const stale: string[] = [];
    for (const [id, until] of Object.entries(all))
      Number(until) > nowMs ? live.add(Number(id)) : stale.push(id);
    if (stale.length) await redis.hDel(autoHangSkipKey, stale);
    return live;
  } catch (e) {
    logToAxiom({ type: 'error', name: 'tree-farm-auto-hang-skip-read', error: safeError(e) });
    return new Set<number>();
  }
}

async function skipAutoHang(userIds: number[], untilMs: number) {
  if (!userIds.length) return;
  try {
    await redis.hSet(
      autoHangSkipKey,
      Object.fromEntries(userIds.map((id) => [String(id), String(untilMs)]))
    );
    await redis.expire(autoHangSkipKey, SKIP_TTL_S);
  } catch (e) {
    logToAxiom({ type: 'error', name: 'tree-farm-auto-hang-skip-write', error: safeError(e) });
  }
}

/** A toggle applies at the next tick, not after the skip runs out. */
async function clearAutoHangSkip(userId: number) {
  try {
    await redis.hDel(autoHangSkipKey, String(userId));
  } catch (e) {
    logToAxiom({ type: 'error', name: 'tree-farm-auto-hang-skip-clear', error: safeError(e) });
  }
}

async function countAutoHang(now: Date) {
  try {
    await redis.hIncrBy(autoHangsPerHourKey, hourField(now), 1);
    await redis.expire(autoHangsPerHourKey, PER_HOUR_TTL_S);
  } catch (e) {
    logToAxiom({ type: 'error', name: 'tree-farm-auto-hang-per-hour-incr', error: safeError(e) });
  }
}

export type AutoHangTree = {
  id: number;
  imageId: number;
  slot: number;
  count: number;
  spots: TreeSpot[];
  /** Who has an ornament on it, so a tick can spread one player's ornaments over trees. */
  placerIds: Set<number>;
};

/** Line trees with their fill and the spot of every ornament on them; moderation-pulled ones dropped. */
export async function readAutoHangTrees(): Promise<AutoHangTree[]> {
  const rows = await dbWrite.$queryRaw<
    {
      id: number;
      imageId: number;
      slot: number;
      spots: TreeSpot[] | null;
      placerIds: number[] | null;
    }[]
  >`
    SELECT t.id, t."imageId", t.slot, o.spots, o."placerIds"
    FROM "EventTree" t
    CROSS JOIN LATERAL (
      SELECT json_agg(json_build_object('x', (p.data ->> 'x')::float, 'y', (p.data ->> 'y')::float)) AS spots,
        array_agg(DISTINCT p."placerId") AS "placerIds"
      FROM "Placement" p WHERE ${ornamentOnImageSql(Prisma.raw('t."imageId"'))}
    ) o
    WHERE t.event = ${EVENT} AND t.status = 'line' AND t.kind = 'line'
      AND t."imageId" IS NOT NULL AND t.slot IS NOT NULL
    ORDER BY t.slot
  `;
  const passing = await Promise.all(rows.map((t) => treeImagePasses(t.imageId)));
  return rows
    .filter((_, i) => passing[i])
    .map((t) => {
      const spots = (t.spots ?? []).filter((s) => Number.isFinite(s.x) && Number.isFinite(s.y));
      return {
        id: t.id,
        imageId: t.imageId,
        slot: t.slot,
        count: t.spots?.length ?? 0,
        spots,
        placerIds: new Set(t.placerIds ?? []),
      };
    });
}

const hasRoom = (t: AutoHangTree) => t.count < TREE_CAPACITY;

/** The tree a tick starts on: `fullest` the fullest with room, `most-room` the emptiest; ties to the lower slot. */
export function firstAutoHangTree(trees: AutoHangTree[], order: AutoHangKnobs['treeOrder']) {
  const open = trees.filter(hasRoom);
  const sign = order === 'fullest' ? -1 : 1;
  return open.sort((a, b) => sign * (a.count - b.count) || a.slot - b.slot)[0] ?? null;
}

/**
 * Where she goes when her tree fills: `nearest-slot` the open tree whose slot is nearest, ties to the
 * higher slot (the next tree along the line as it is drawn); `fullest` the first-tree rule again.
 */
export function nextAutoHangTree(
  trees: AutoHangTree[],
  fromSlot: number,
  mode: AutoHangKnobs['nextTree']
) {
  if (mode === 'fullest') return firstAutoHangTree(trees, 'fullest');
  const open = trees.filter(hasRoom);
  return (
    open.sort(
      (a, b) => Math.abs(a.slot - fromSlot) - Math.abs(b.slot - fromSlot) || b.slot - a.slot
    )[0] ?? null
  );
}

/**
 * The tree for one player's next hang: Civchan's tree, unless the player already has an ornament on
 * it; then the open tree without one of theirs that `nextTree` picks, else Civchan's tree.
 */
export function autoHangTreeFor(
  trees: AutoHangTree[],
  tree: AutoHangTree,
  userId: number,
  mode: AutoHangKnobs['nextTree']
) {
  if (!tree.placerIds.has(userId)) return tree;
  const without = trees.filter((t) => t.id !== tree.id && !t.placerIds.has(userId));
  return nextAutoHangTree(without, tree.slot, mode) ?? tree;
}

/** Opted-in players, read off the partial index. */
async function readOptedIn() {
  const rows = await dbWrite.$queryRaw<{ id: number }[]>`
    SELECT u.id FROM "User" u WHERE ${autoHangOnSql()}
  `;
  return rows.map((r) => r.id);
}

type BotStats = { today: number; last: Date | null };

/** Per opted-in player, today's bot hangs and the latest; and this hour's total among them. */
async function readBotStats(userIds: number[], now: Date) {
  const hourStart = new Date(now);
  hourStart.setUTCMinutes(0, 0, 0);
  const rows = await dbWrite.$queryRaw<
    { userId: number; today: number; last: Date; thisHour: number }[]
  >`
    SELECT p."placerId" AS "userId", count(*)::int AS today, max(p."createdAt") AS last,
      count(*) FILTER (WHERE p."createdAt" >= ${hourStart})::int AS "thisHour"
    FROM "Placement" p
    WHERE ${civchanHungTodaySql(Prisma.sql`ANY(${userIds}::int[])`)}
    GROUP BY p."placerId"
  `;
  const stats = new Map<number, BotStats>(rows.map((r) => [r.userId, r]));
  return { stats, thisHour: rows.reduce((sum, r) => sum + r.thisHour, 0) };
}

/** Fewest bot hangs today first, then the longest since their last, then by id. */
function fairOrder(userIds: number[], stats: Map<number, BotStats>) {
  const at = (id: number) => stats.get(id)?.last?.getTime() ?? -1;
  return [...userIds].sort(
    (a, b) => (stats.get(a)?.today ?? 0) - (stats.get(b)?.today ?? 0) || at(a) - at(b) || a - b
  );
}

type DueOrnament = { cosmeticId: number; scale: number };

/**
 * The ornaments of these players recharged (last hung at or before `lastHungBy`) and not opted out, in
 * id order. `lastHungAt` is the cheap read; placeOrnament's recharge rule stays the authority.
 */
async function readDueOrnaments(userIds: number[], lastHungBy: Date) {
  const rows = await dbWrite.$queryRaw<{ userId: number; cosmeticId: number; data: unknown }[]>`
    SELECT uc."userId", c.id AS "cosmeticId", c.data
    FROM "UserCosmetic" uc
    JOIN "Cosmetic" c ON c.id = uc."cosmeticId"
    WHERE uc."userId" = ANY(${userIds}::int[]) AND ${stickerOrnamentSql()}
    GROUP BY uc."userId", c.id
    HAVING bool_and(uc.data ->> ${AUTO_HANG_OPT_OUT_KEY} IS DISTINCT FROM 'false')
      AND coalesce(max(uc.data ->> 'lastHungAt'), '') <= ${lastHungBy.toISOString()}
    ORDER BY uc."userId", c.id
  `;
  const hidden = new Set(await hiddenOrnamentIds([...new Set(rows.map((r) => r.cosmeticId))]));
  const { default: scale } = await getOrnamentScale();
  const due = new Map<number, DueOrnament[]>();
  for (const r of rows) {
    if (hidden.has(r.cosmeticId)) continue;
    const list = due.get(r.userId) ?? [];
    list.push({
      cosmeticId: r.cosmeticId,
      scale: scaleForContent(scale, parseStickerContentScale(r.data)),
    });
    due.set(r.userId, list);
  }
  return due;
}

type RefusalClass = 'ornament' | 'tree' | 'user';
const REFUSAL_CLASS: Record<HangRefusalCode, RefusalClass> = {
  hungToday: 'ornament',
  ratingRefused: 'ornament',
  notOrnament: 'ornament',
  notOwned: 'ornament',
  full: 'tree',
  notOnLine: 'tree',
  optedOut: 'ornament',
  notPlayer: 'user',
  autoHangOff: 'user',
  // Event access is decided per player (a testers rollout), so one refusal never ends the tick.
  eventClosed: 'user',
};

function isLockTimeout(e: unknown) {
  let text = (e as Error)?.message ?? '';
  try {
    text += JSON.stringify(e ?? '');
  } catch {
    // A circular error: the message alone decides.
  }
  return /lock timeout|55P03/.test(text);
}

export type AutoHangTickResult = {
  tick: string;
  skipped?: string;
  optedIn: number;
  budget: number;
  hung: number;
  refusedByCode: Record<string, number>;
  botHangsThisHour: number;
  ms: number;
};

type Deps = {
  now?: () => Date;
  /** The live push after each hang. */
  onHung?: typeof sendHungOrnament;
  isMember?: IsMember;
};

/**
 * One minute of Civchan: hang opted-in players' due ornaments round robin, one per player per pass,
 * fewest bot hangs today first, within the tick's budget and the hourly cap, each through
 * placeOrnament so every rule and lock a person's hang meets applies.
 */
export async function runAutoHangTick({
  now = () => new Date(),
  onHung = sendHungOrnament,
  isMember,
}: Deps = {}): Promise<AutoHangTickResult> {
  const startedAt = Date.now();
  const tick = randomUUID();
  const refusedByCode: Record<string, number> = {};
  const result = (r: Partial<AutoHangTickResult>): AutoHangTickResult => ({
    tick,
    optedIn: 0,
    budget: 0,
    hung: 0,
    refusedByCode,
    botHangsThisHour: 0,
    ...r,
    ms: Date.now() - startedAt,
  });

  if (!isAutoHangRunOn() || !isTreeLineOn()) return result({ skipped: 'off' });
  const knobs = await getAutoHangKnobs();
  if (knobs.paused) return result({ skipped: 'paused' });
  const start = now();
  if (
    start < TREE_FARM_2026_STARTS_AT ||
    start.getTime() >= TREE_FARM_2026_ENDS_AT.getTime() - knobs.stopBeforeEndMs
  )
    return result({ skipped: 'closed' });

  const optedIn = await readOptedIn();
  if (!optedIn.length) return result({ skipped: 'none opted in' });

  let trees = await readAutoHangTrees();
  let readAt = Date.now();
  const room = trees.reduce((sum, t) => sum + Math.max(0, TREE_CAPACITY - t.count), 0);

  const { stats, thisHour } = await readBotStats(optedIn, start);
  let botHangsThisHour: number;
  try {
    const stored = Number((await redis.hGet(autoHangsPerHourKey, hourField(start))) ?? 0);
    botHangsThisHour = Math.max(stored, thisHour);
  } catch (e) {
    // Fails closed: without the count the cap cannot be kept.
    logToAxiom({ type: 'error', name: 'tree-farm-auto-hang-per-hour-read', error: safeError(e) });
    return result({ skipped: 'hour count unreadable', optedIn: optedIn.length });
  }

  const budget = Math.min(
    Math.ceil(optedIn.length / knobs.playersPerHangPerTick),
    knobs.perHourMax - botHangsThisHour,
    knobs.maxPerTick,
    room
  );
  const base = { optedIn: optedIn.length, botHangsThisHour };
  if (budget <= 0) return result({ ...base, budget: Math.max(0, budget) });

  const lastHungBy = new Date(start.getTime() - ORNAMENT_RECHARGE_MS);
  const skips =
    knobs.skipUnhangableMs > 0 ? await readAutoHangSkips(start.getTime()) : new Set<number>();
  const queue = fairOrder(
    optedIn.filter((id) => !skips.has(id)),
    stats
  );
  const events: Parameters<Tracker['treeFarmAutoHang']>[0] = [];
  const refusal = (userId: number, cosmeticId: number, code: string, treeId = 0) => {
    refusedByCode[code] = (refusedByCode[code] ?? 0) + 1;
    events.push({ tick, userId, cosmeticId, kind: 'refused', code, treeId, placementId: 0 });
  };

  type Player = { userId: number; due: DueOrnament[] };
  let pending: Player[] = [];
  let nextPass: Player[] = [];
  let cursor = 0;
  let hung = 0;

  // The front of the queue only: enough players for the budget left, so the ornament read scales
  // with the tick, not with everyone opted in.
  async function loadPlayers(wanted: number) {
    while (
      cursor < queue.length &&
      pending.length < wanted &&
      Date.now() - startedAt < knobs.wallMs
    ) {
      const batch = queue.slice(cursor, cursor + Math.max(wanted - pending.length, 1));
      cursor += batch.length;
      const eligibility = await getAutoHangEligibility(batch, isMember);
      const eligible = batch.filter((id) => eligibility.get(id)?.eligible);
      const due = await readDueOrnaments(eligible, lastHungBy);
      for (const userId of eligible) {
        const list = due.get(userId);
        if (list?.length) pending.push({ userId, due: list });
      }
      if (knobs.skipUnhangableMs > 0)
        await skipAutoHang(
          batch.filter((id) => !due.get(id)?.length),
          start.getTime() + knobs.skipUnhangableMs
        );
    }
  }

  let tree = firstAutoHangTree(trees, knobs.treeOrder);
  // Trees that refused full or off-line stay out for the tick, so a stale count cannot bounce her between two.
  const refusedTrees = new Set<number>();
  const refetchMs = Math.min(knobs.refetchMs, knobs.wallMs);
  const reread = async () => {
    trees = (await readAutoHangTrees()).filter((t) => !refusedTrees.has(t.id));
    readAt = Date.now();
    const same = tree && trees.find((t) => t.id === tree?.id);
    tree =
      same && hasRoom(same)
        ? same
        : tree
        ? nextAutoHangTree(trees, tree.slot, knobs.nextTree)
        : firstAutoHangTree(trees, knobs.treeOrder);
  };
  const moveOn = (from: AutoHangTree) => {
    tree = nextAutoHangTree(
      trees.filter((t) => t.id !== from.id),
      from.slot,
      knobs.nextTree
    );
  };

  while (hung < budget && tree && Date.now() - startedAt < knobs.wallMs) {
    if (pending.length < budget - hung) await loadPlayers(budget - hung);
    if (!pending.length) {
      if (!nextPass.length) break;
      [pending, nextPass] = [nextPass, []];
      continue;
    }
    if (Date.now() - readAt >= refetchMs) {
      await reread();
      if (!tree) break;
    }

    const player = pending[0];
    const ornament = player.due[0];
    const on = autoHangTreeFor(trees, tree, player.userId, knobs.nextTree);
    const spot = pickAutoHangSpot(on.spots, knobs.spotMinGap);
    try {
      const placed = await placeOrnament({
        placerId: player.userId,
        imageId: on.imageId,
        data: { cosmeticId: ornament.cosmeticId, ...spot, scale: ornament.scale, rotation: 0 },
        hasTrack: false,
        botHang: true,
        onHung,
      });
      hung++;
      await countAutoHang(now());
      events.push({
        tick,
        userId: player.userId,
        cosmeticId: ornament.cosmeticId,
        kind: 'hang',
        code: '',
        treeId: on.id,
        placementId: placed.placementId,
      });
      on.count = placed.ornaments;
      on.spots.push(spot);
      on.placerIds.add(player.userId);
      pending.shift();
      player.due.shift();
      if (player.due.length) nextPass.push(player);
      if (placed.full && on === tree) moveOn(on);
    } catch (e) {
      const code = hangRefusalCode(e);
      const kind: RefusalClass | 'lock' | 'unknown' = code
        ? REFUSAL_CLASS[code]
        : isLockTimeout(e)
        ? 'lock'
        : 'unknown';
      refusal(player.userId, ornament.cosmeticId, code ?? kind, on.id);
      if (kind === 'ornament') {
        // Drop the ornament for the day; the player keeps their turn with the next one.
        player.due.shift();
        if (!player.due.length) pending.shift();
      } else if (kind === 'tree') {
        refusedTrees.add(on.id);
        await reread();
      } else if (kind === 'lock') {
        // Drop a locked spread-to tree until the next reread, or the same player picks it again.
        if (on === tree) moveOn(on);
        else trees = trees.filter((t) => t.id !== on.id);
      } else {
        // A player refusal, or one we cannot read: leave them for this tick, their switches alone.
        pending.shift();
        if (kind === 'unknown')
          logToAxiom({ type: 'error', name: 'tree-farm-auto-hang-error', error: safeError(e) });
      }
    }
  }

  await new Tracker()
    .treeFarmAutoHang(events)
    .catch((e) =>
      logToAxiom({ type: 'error', name: 'tree-farm-auto-hang-track', error: safeError(e) })
    );
  const out = result({ ...base, budget, hung, botHangsThisHour: botHangsThisHour + hung });
  logToAxiom({ type: 'info', name: 'tree-farm-auto-hang-tick', payload: out });
  if (hung > budget)
    logToAxiom({ type: 'error', name: 'tree-farm-auto-hang-over-budget', payload: out });
  return out;
}
