import { Prisma } from '@prisma/client';
import { TRPCError } from '@trpc/server';
import { constants } from '~/server/common/constants';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import {
  bustFetchThroughCache,
  fetchThroughCache,
  refreshFetchThroughCache,
} from '~/server/utils/cache-helpers';
import { REDIS_KEYS } from '~/server/redis/client';
import { getEventAccess } from '~/server/events/event-access';
import { treeFarmHangerSql } from '~/server/events/tree-farm/player';
import { TREE_FARM_STARTER_CLAIM_KEY } from '~/server/events/tree-farm/starter.service';
import {
  hangReadyAtSql,
  hungTodaySql,
  ORNAMENT_RECHARGE_MS,
  ornamentOnImageSql,
  ornamentPlacementData,
  ornamentRefusal,
  stickerOrnamentEverSql,
  stickerOrnamentSql,
} from '~/server/events/tree-farm/ornament-row';
import { treefarm2026 } from '~/server/events/treefarm2026.event';
import type { StickerPlacementRow } from '~/server/selectors/sticker-placement-row.selector';
import { stickerPlacementRowSelect } from '~/server/selectors/sticker-placement-row.selector';
import { getFeatureFlagsLazy } from '~/server/services/feature-flags.service';
import { assertCanPlace } from '~/server/services/placement-moderation.service';
import { mergedCosmeticDataSql } from '~/server/services/cosmetic.service';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { EVENT_WAIVER } from '~/server/services/placement-count-predicates';
import { throwAuthorizationError, throwBadRequestError } from '~/server/utils/errorHandling';
import { canPlayEvent } from '~/shared/constants/event-access.constants';
import {
  AUTO_HANG_OPT_OUT_KEY,
  AUTO_HANG_SETTING,
  ORNAMENT_NOTES_PER_HOUR,
  TREE_CAPACITY,
  TREE_FARM_2026_EVENT,
} from '~/shared/constants/treefarm2026.constants';
import {
  isStickerKeptOffImage,
  stickerPlacementRefusal,
} from '~/shared/constants/cosmetic-flags.constants';
import { isOrnamentData } from '~/shared/utils/ornament';
import type { StickerPlacementInput } from '~/shared/utils/sticker-placement';
import { normalizeStickerComment } from '~/shared/utils/sticker-placement';
import { getOrnamentScale, ornamentMaxScaleFor } from './ornament-scale';
import { profileTreeOnSql } from './profile-tree';
import { getLoadInMs } from './tuning';

const EVENT = TREE_FARM_2026_EVENT;

/**
 * Class key for the per-placer advisory lock: taken before any row lock (placeOrnament takes it,
 * then the tree row). Distinct from the free tier's 0x74ee0001/2 (free-placement.service.ts).
 */
export const TREE_FARM_PLACER_LOCK = 0x74ee0010;
const LOCK_TIMEOUT = '3s';

export type EventTreeStatus =
  | 'generating'
  | 'ready'
  | 'line'
  | 'full'
  | 'private_open'
  | 'private_full'
  | 'shipped'
  | 'failed';

/**
 * The no-viewer machinery switch: the line job, generation and the tree lookup in sticker
 * placement. Dark, so it reads OFF until Flipt says otherwise (feature-flags.service.ts).
 */
export const isTreeLineOn = () => !!getFeatureFlagsLazy({}).treeFarm2026Line;

/** Ornament notes, switched off at runtime by creating the Flipt flag disabled. On by default. */
export const areOrnamentNotesOn = () => !!getFeatureFlagsLazy({}).treeFarm2026Notes;

/**
 * The tree an image is, if any. Only consulted while the line switch is on, which is only after the
 * EventTree migration has been applied: before that, sticker placement never touches the table.
 */
export async function findEventTreeByImage(imageId: number) {
  if (!isTreeLineOn()) return null;
  const [tree] = await dbWrite.$queryRaw<{ id: number; status: EventTreeStatus }[]>`
    SELECT id, status FROM "EventTree" WHERE "imageId" = ${imageId} AND event = ${EVENT}
  `;
  return tree ?? null;
}

/**
 * Why a hang was refused, for Civchan's job: whether to drop the ornament, the tree, the player for
 * this tick, or the tick. Carried as the error's `cause`; the message a person sees is unchanged.
 */
export type HangRefusalCode =
  | 'eventClosed'
  | 'notPlayer'
  | 'notOwned'
  | 'notOrnament'
  | 'ratingRefused'
  | 'notOnLine'
  | 'full'
  | 'hungToday'
  | 'autoHangOff'
  | 'optedOut';

export class HangRefusal extends Error {
  constructor(readonly code: HangRefusalCode) {
    super(code);
  }
}

/** The refusal code a placeOrnament error carries, or null for any other failure. */
export const hangRefusalCode = (error: unknown): HangRefusalCode | null => {
  const cause = (error as { cause?: unknown } | null)?.cause;
  return cause instanceof HangRefusal ? cause.code : null;
};

function refuse(code: HangRefusalCode, message: string): never {
  throw throwBadRequestError(message, new HangRefusal(code));
}

export async function assertCanPlayTreeFarm(userId: number, isModerator?: boolean) {
  const access = await getEventAccess(treefarm2026, { id: userId, isModerator });
  if (!canPlayEvent(access))
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'The Tree Farm is closed',
      cause: new HangRefusal('eventClosed'),
    });

  if (!(await canHangTreeFarm(userId)))
    refuse('notPlayer', "Your account can't hang ornaments in this event");
}

/** Whether the account passes treeFarmHangerSql. Not whether the event is open: see assertCanPlayTreeFarm. */
export async function canHangTreeFarm(userId: number) {
  const [row] = await dbWrite.$queryRaw<{ eligible: boolean }[]>`
    SELECT ${treeFarmHangerSql()} AS eligible FROM "User" u WHERE u.id = ${userId}
  `;
  return !!row?.eligible;
}

export type PlaceOrnamentInput = {
  /** From the session, never the request body. */
  placerId: number;
  placerIsModerator?: boolean;
  imageId: number;
  data: Omit<StickerPlacementInput, 'cosmeticId'> & { cosmeticId: number };
  hasTrack: boolean;
  /** After the hang commits: the placement row as the sticker listing reads it, and the tree's fill. */
  onHung?: (hang: OrnamentHang) => void;
  /** Civchan hanging for the placer: a line tree only, and the placement is marked `autoHung`. */
  botHang?: boolean;
  /** The placer's profile-tree flag: they may hang on a tree its planter shows on their profile. */
  profileTreeOn?: boolean;
};

export type OrnamentHang = {
  row: StickerPlacementRow;
  treeId: number;
  ornaments: number;
  full: boolean;
  shipsAt: Date | null;
};

/**
 * Hangs an ornament on a tree on the line.
 *
 * Nothing is consumed: owning an ornament is the right to hang it once per UTC day. Every rule is
 * decided inside one transaction under, in this order, the placer's advisory lock (so their own
 * two tabs on two trees cannot both pass the once-a-day check) and the tree's row lock (so one past
 * capacity is refused and a full or shipped tree takes nothing). Nothing else in this transaction locks.
 */
export async function placeOrnament({
  placerId,
  placerIsModerator,
  imageId,
  data,
  hasTrack,
  onHung,
  botHang = false,
  profileTreeOn = false,
}: PlaceOrnamentInput) {
  if (hasTrack) throw throwBadRequestError('Ornaments hang still');
  await assertCanPlayTreeFarm(placerId, placerIsModerator);
  // A private tree is its sponsor's, so blocks between sponsor and placer apply. The placement row
  // stays OFFICIAL's either way (see the create below).
  const [owner] = await dbWrite.$queryRaw<{ sponsorId: number | null }[]>`
    SELECT "sponsorId" FROM "EventTree" WHERE "imageId" = ${imageId} AND event = ${EVENT}
  `;
  await assertCanPlace({
    ownerId: owner?.sponsorId ?? constants.system.officialUserId,
    placerId,
  });

  // Refused at write: a note that fails the text checks never lands.
  const comment = normalizeStickerComment(data.comment);
  if (comment && !areOrnamentNotesOn())
    throw throwBadRequestError('Ornament notes are off right now');
  await throwOnBlockedUserContent(comment, { surface: 'sticker-placement' });

  const [cosmetic] = await dbWrite.$queryRaw<
    {
      id: number;
      createdById: number | null;
      data: unknown;
      owned: boolean;
      flags: number;
      imageNsfwLevel: number;
    }[]
  >`
    SELECT c.id, c."createdById", c.data, c.flags,
      COALESCE((SELECT i."nsfwLevel" FROM "Image" i WHERE i.id = ${imageId}), 0) AS "imageNsfwLevel",
      EXISTS (SELECT 1 FROM "UserCosmetic" uc
              WHERE uc."cosmeticId" = c.id AND uc."userId" = ${placerId}) AS owned
    FROM "Cosmetic" c
    WHERE c.id = ${data.cosmeticId} AND c.type = 'Sticker'::"CosmeticType"
  `;
  if (!cosmetic || !isOrnamentData(cosmetic.data))
    refuse('notOrnament', 'Only ornaments go on trees');
  if (!cosmetic.owned)
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: "You don't have that ornament",
      cause: new HangRefusal('notOwned'),
    });
  // The sticker placement-rating gate, as on every other placement: an ornament rated for mature
  // images only never goes on a (PG) tree.
  if (
    isStickerKeptOffImage({
      cosmeticFlags: cosmetic.flags,
      imageNsfwLevel: cosmetic.imageNsfwLevel,
    })
  )
    refuse('ratingRefused', stickerPlacementRefusal(cosmetic.flags));

  // Must match the client's per-ornament cap (scaleForContent), or valid placements are refused.
  const maxScale = ornamentMaxScaleFor((await getOrnamentScale()).max, cosmetic.data);
  if (data.scale > maxScale)
    throw throwBadRequestError(
      `This ornament can be up to ${Math.round(maxScale * 100)}% of the tree's width`
    );

  const result = await dbWrite.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TREE_FARM_PLACER_LOCK}::int, ${placerId}::int)`;
    // Re-read here: the tick read these up to wallMs ago. An "off" committed before this read wins;
    // one landing during this transaction does not (toggles do not take the placer lock).
    if (botHang) {
      const [civchan] = await tx.$queryRaw<{ on: boolean; optedOut: boolean }[]>`
        SELECT ((u.settings -> ${AUTO_HANG_SETTING}) ->> ${EVENT}) = 'true' AS on,
          EXISTS (SELECT 1 FROM "UserCosmetic" uc
                  WHERE uc."userId" = u.id AND uc."cosmeticId" = ${data.cosmeticId}
                    AND uc.data ->> ${AUTO_HANG_OPT_OUT_KEY} = 'false') AS "optedOut"
        FROM "User" u WHERE u.id = ${placerId}
      `;
      if (!civchan?.on) refuse('autoHangOff', 'Civchan is off for this player');
      if (civchan.optedOut) refuse('optedOut', 'This ornament is not for Civchan to hang');
    }

    const [tree] = await tx.$queryRaw<
      { id: number; status: EventTreeStatus; kind: string; sponsorId: number | null }[]
    >`
      SELECT id, status, kind, "sponsorId" FROM "EventTree"
      WHERE "imageId" = ${imageId} AND event = ${EVENT}
      FOR UPDATE
    `;
    if (!tree) refuse('notOnLine', 'That is not a tree on the line');
    if (tree.status === 'full' || tree.status === 'private_full')
      refuse('full', 'This tree is loading onto the truck');
    if (tree.status === 'shipped') refuse('notOnLine', 'This tree has shipped');
    const isPrivate = tree.status === 'private_open';
    if (tree.status !== 'line' && !isPrivate) refuse('notOnLine', 'That is not a tree on the line');
    // Civchan never hangs on a private tree, whoever's it is.
    if (botHang && (isPrivate || tree.kind !== 'line'))
      refuse('notOnLine', 'That is not a tree on the line');
    // The only gate on a private tree: tree images skip the placement visibility check. Its members
    // hang; so does anyone, on the tree its planter shows on their profile, except a removed friend.
    if (isPrivate) {
      const [member] = await tx.$queryRaw<{ active: boolean }[]>`
        SELECT "removedAt" IS NULL AS active FROM "EventTreeMember"
        WHERE "treeId" = ${tree.id} AND "userId" = ${placerId}
      `;
      if (
        !member?.active &&
        !(member === undefined && profileTreeOn && (await isOnProfile(tx, tree)))
      )
        throw throwAuthorizationError('Only friends invited to this tree can hang on it');
    }

    const ornaments = await countOrnaments(tx, imageId);
    const [hungToday] = await tx.$queryRaw<{ hung: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM "Placement" p WHERE ${hungTodaySql(
          Prisma.sql`${placerId}`,
          Prisma.sql`${cosmetic.id}`
        )}
      ) AS hung
    `;
    const refusal = ornamentRefusal({ ornaments, hungToday: !!hungToday?.hung });
    if (refusal) refuse(ornaments >= TREE_CAPACITY ? 'full' : 'hungToday', refusal);

    // Notes per placer per hour. Counted here rather than in Redis because the placer lock above
    // already serialises this placer, so the count is exact and fails closed.
    if (comment) {
      const [notes] = await tx.$queryRaw<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM "Placement" p
        WHERE p."placerId" = ${placerId} AND p.free = true
          AND p."createdAt" > now() - interval '1 hour'
          AND p.data ->> 'waiver' = ${EVENT_WAIVER}
          AND p.data ? 'comment'
      `;
      if ((notes?.n ?? 0) >= ORNAMENT_NOTES_PER_HOUR)
        throw throwBadRequestError(
          'Too many ornament notes for now. Hang it without a note, or try later'
        );
    }

    const hungAt = new Date();
    const placement = await tx.placement.create({
      data: {
        surface: 'sticker',
        targetType: 'image',
        targetId: imageId,
        ownerId: constants.system.officialUserId,
        placerId,
        sellerId: cosmetic.createdById,
        amount: 0,
        free: true,
        status: 'approved',
        resolvedAt: new Date(),
        data: ornamentPlacementData({
          cosmeticId: cosmetic.id,
          pose: data,
          comment: comment || undefined,
          treeId: tree.id,
          autoHung: botHang,
          readyAt: new Date(hungAt.getTime() + ORNAMENT_RECHARGE_MS).toISOString(),
        }),
      },
      select: stickerPlacementRowSelect,
    });

    // The ornament's own record of its last hang: Civchan's cheap "due" read. The recharge rule
    // above stays on Placement.
    const lastHungAt = hungAt.toISOString();
    await tx.$executeRaw`
      UPDATE "UserCosmetic" uc
      SET data = ${mergedCosmeticDataSql(
        Prisma.raw('uc.data'),
        botHang ? { lastHungAt, lastAutoHungAt: lastHungAt } : { lastHungAt },
        []
      )}
      WHERE uc."userId" = ${placerId} AND uc."cosmeticId" = ${cosmetic.id}
    `;

    const full = ornaments + 1 >= TREE_CAPACITY;
    const [filled] = full
      ? await tx.$queryRaw<{ fullAt: Date }[]>`
          UPDATE "EventTree" SET status = ${isPrivate ? 'private_full' : 'full'}, "fullAt" = now()
          WHERE id = ${tree.id}
          RETURNING "fullAt"
        `
      : [];

    return {
      placement,
      treeId: tree.id,
      ornaments: ornaments + 1,
      full,
      fullAt: filled?.fullAt ?? null,
    };
  });

  await bustFetchThroughCache(`${EVENT}:line:view`).catch(() => null);
  await refreshMyReadyCount(placerId);
  // The hang has committed: a failed push must not report it as failed.
  try {
    onHung?.({
      row: result.placement,
      treeId: result.treeId,
      ornaments: result.ornaments,
      full: result.full,
      shipsAt: shipsAt(result.fullAt, await getLoadInMs()),
    });
  } catch (error) {
    logToAxiom({ name: 'treefarm.live', type: 'warning', message: (error as Error).message });
  }

  return {
    placementId: result.placement.id,
    status: 'approved' as const,
    ornaments: result.ornaments,
    capacity: TREE_CAPACITY,
    full: result.full,
  };
}

async function isOnProfile(
  tx: Pick<typeof dbWrite, '$queryRaw'>,
  tree: { sponsorId: number | null }
) {
  if (!tree.sponsorId) return false;
  const [row] = await tx.$queryRaw<{ shown: boolean }[]>`
    SELECT ${profileTreeOnSql(tree.sponsorId)} AS shown
  `;
  return !!row?.shown;
}

/** Approved sticker placements on one image. Inside a tree's row lock it is the slot count. */
export async function countOrnaments(client: Pick<typeof dbWrite, '$queryRaw'>, imageId: number) {
  const [row] = await client.$queryRaw<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM "Placement" p WHERE ${ornamentOnImageSql(Prisma.sql`${imageId}`)}
  `;
  return row?.n ?? 0;
}

/** When a full tree ships, given when it filled and the load-in (getLoadInMs). */
export const shipsAt = (fullAt: Date | null, loadInMs: number) =>
  fullAt ? new Date(fullAt.getTime() + loadInMs) : null;

const str = (v: unknown) => (typeof v === 'string' ? v : null);

/** The viewer's ornaments of this event, newest obtained first, with what a card draws, and when each recharging one is ready. */
async function readMyOrnaments(db: typeof dbRead, userId: number) {
  return db.$queryRaw<
    {
      cosmeticId: number;
      name: string;
      data: Record<string, unknown> | null;
      starter: boolean;
      readyAt: Date | null;
    }[]
  >`
    SELECT "cosmeticId", name, data, starter, "readyAt" FROM (
      SELECT DISTINCT ON (c.id) c.id AS "cosmeticId", c.name, c.data,
        -- A cosmetic held under several claimKeys sorts by its newest claim.
        max(uc."obtainedAt") OVER (PARTITION BY c.id) AS "obtainedAt",
        uc."claimKey" = ${TREE_FARM_STARTER_CLAIM_KEY} AS starter,
        (
          SELECT max(${hangReadyAtSql}) FROM "Placement" p
          WHERE ${hungTodaySql(Prisma.sql`${userId}`, Prisma.raw('c.id'))}
        ) AS "readyAt"
      FROM "UserCosmetic" uc
      JOIN "Cosmetic" c ON c.id = uc."cosmeticId"
      WHERE uc."userId" = ${userId}
        AND ${stickerOrnamentSql()}
      ORDER BY c.id, starter DESC
    ) mine
    ORDER BY "obtainedAt" DESC, "cosmeticId" DESC
  `;
}

type ReadyRow = { readyAt: Date | null };
const countReady = (rows: ReadyRow[]) => rows.filter((r) => !r.readyAt).length;
/** The soonest a recharging ornament is ready; null when none is recharging. */
const nextReadyAt = (rows: ReadyRow[]) =>
  rows.reduce<Date | null>(
    (min, r) => (r.readyAt && (!min || r.readyAt < min) ? r.readyAt : min),
    null
  );

export async function getMyTreeFarm(userId: number) {
  const rows = await readMyOrnaments(dbWrite, userId);
  return {
    starterCosmeticId: rows.find((r) => r.starter)?.cosmeticId ?? null,
    ornaments: rows.map(({ cosmeticId, name, data, readyAt }) => ({
      cosmeticId,
      name,
      url: str(data?.url),
      shape: str(data?.shape),
      color: str(data?.color),
      tier: str(data?.tier),
      hungToday: !!readyAt,
      readyAt,
    })),
    readyToday: countReady(rows),
    nextReadyAt: nextReadyAt(rows),
  };
}

/**
 * The showcase picker's tiles: every ornament the viewer holds, retired ones included, newest obtained
 * first. readMyOrnaments feeds the hang tray too, so it stays live-only.
 */
export async function getMyShowcaseOrnaments(userId: number) {
  const rows = await dbWrite.$queryRaw<
    { cosmeticId: number; name: string; data: Record<string, unknown> | null }[]
  >`
    SELECT c.id AS "cosmeticId", c.name, c.data
    FROM "UserCosmetic" uc
    JOIN "Cosmetic" c ON c.id = uc."cosmeticId"
    WHERE uc."userId" = ${userId} AND ${stickerOrnamentEverSql()}
    GROUP BY c.id
    ORDER BY max(uc."obtainedAt") DESC, c.id DESC
  `;
  return rows.map(({ cosmeticId, name, data }) => ({ cosmeticId, name, url: str(data?.url) }));
}

// The site-wide event strip's count, so a replica read cached per user. The entry carries when the
// next recharging ornament is ready, and a read past that re-reads, so the count never waits out the TTL.
const READY_COUNT_CACHE = { ttl: 5 * 60 };
const readyCountKey = (userId: number) =>
  `${REDIS_KEYS.CACHES.TREE_FARM_READY_COUNT}:${userId}` as const;

type ReadyCountEntry = { ready: number; nextReadyAt: string | null };
const readReadyCount = async (db: typeof dbRead, userId: number): Promise<ReadyCountEntry> => {
  const rows = await readMyOrnaments(db, userId);
  return { ready: countReady(rows), nextReadyAt: nextReadyAt(rows)?.toISOString() ?? null };
};

/** getMyTreeFarm's `readyToday` for the event strip: ornaments owned and not recharging. */
export async function getMyReadyCount(userId: number) {
  const entry = await fetchThroughCache(
    readyCountKey(userId),
    () => readReadyCount(dbRead, userId),
    // The miss is a few ms: a second tab need not wait the default 5 s for the lock.
    { ...READY_COUNT_CACHE, lockTTL: 2 }
  );
  if (!entry.nextReadyAt || Date.parse(entry.nextReadyAt) > Date.now()) return entry.ready;
  const fresh = await refreshFetchThroughCache(
    readyCountKey(userId),
    () => readReadyCount(dbRead, userId),
    READY_COUNT_CACHE
  );
  return (fresh ?? entry).ready;
}

/**
 * After a hang, from the primary: a replica read straight after could still count the ornament.
 * A failed read marks the entry stale instead. Never throws.
 */
export function refreshMyReadyCount(userId: number) {
  return refreshFetchThroughCache(
    readyCountKey(userId),
    () => readReadyCount(dbWrite, userId),
    READY_COUNT_CACHE
  );
}
