import { Prisma } from '@prisma/client';
import { REDIS_KEYS } from '~/server/redis/client';
import { dbRead } from '~/server/db/client';
import {
  fetchThroughCache,
  type FetchThroughRefillOutcome,
  refillFetchThroughCache,
} from '~/server/utils/cache-helpers';
import { CacheTTL } from '~/server/common/constants';
import { DomainColor } from '~/shared/utils/prisma/enums';

// KeyValue key holding the last date `prepare-leaderboard` finished populating a
// board. Defined in this module rather than leaderboard.service or the job itself:
// both of those reach ~/server/trpc (prom collectors at import) and this file sits on
// the image/model feed path, which touches neither today.
export const leaderboardPopulatedKey = (id: string) => `leaderboard:populated:${id}`;

export const newCreatorEntities = ['images', 'models'] as const;
export type NewCreatorEntity = (typeof newCreatorEntities)[number];

// Only the top slice feeds the browse feed. The board itself stores 1,000, but a
// discovery shelf that reaches position 800 is no longer showcasing anyone, and
// the id list becomes an unwieldy `IN (...)`.
const FEED_CREATOR_LIMIT = 200;
const NEW_CREATORS_TTL = CacheTTL.hour;

// Which board backs each (entity, domain) pair. Red gets its own board because a
// SFW-scored board misrepresents creators whose traction is on mature content;
// green/blue share the SFW board. An unresolved domain falls back to SFW.
//
// `domain` MUST come from `getRequestBoardDomainColor`, not `getRequestDomainColor`:
// the latter never returns `red` in production (civitai.red is configured as both
// blue and red, and the color walk hits blue first), which would silently pin every
// host to the SFW board.
const BOARD_IDS: Record<NewCreatorEntity, { sfw: string; red: string }> = {
  images: { sfw: 'images-new', red: 'images-new-red' },
  models: { sfw: 'new_creators', red: 'new_creators-red' },
};

export function getNewCreatorBoardId(entity: NewCreatorEntity, domain?: DomainColor) {
  const ids = BOARD_IDS[entity];
  return domain === DomainColor.red ? ids.red : ids.sfw;
}

/**
 * User ids currently on a "new & upcoming" board.
 *
 * Resolved server-side from a board id rather than accepted from the client: an
 * endpoint that takes an arbitrary userId array is a general-purpose
 * "content from these N users" filter, which is not what we're shipping.
 *
 * Reads the date `prepare-leaderboard` last marked complete, not the newest date
 * present. The job writes in concurrent batches that land out of order, so the newest
 * date can be half-written for the duration of a run and taking it unconditionally
 * would pin a truncated creator list for the whole cache TTL. Completeness cannot be
 * inferred from the rows — see `markLeaderboardPopulated`.
 *
 * Falls back to the newest date when no marker exists yet (the window between deploy
 * and the first nightly run), which is no worse than the pre-marker behavior.
 *
 * `maxFollowers` filters before the LIMIT, so lower-ranked creators backfill the list
 * rather than it shrinking. It gets its own cache entry: the uncapped list also backs
 * the browse feed, which does not apply the cap.
 */
export async function getNewCreatorUserIds({
  entity,
  domain,
  maxFollowers,
}: {
  entity: NewCreatorEntity;
  domain?: DomainColor;
  maxFollowers?: number;
}): Promise<number[]> {
  const boardId = getNewCreatorBoardId(entity, domain);
  return await fetchThroughCache(
    newCreatorsCacheKey(boardId, maxFollowers),
    () => queryNewCreatorUserIds(boardId, maxFollowers),
    { ttl: NEW_CREATORS_TTL }
  );
}

function newCreatorsCacheKey(boardId: string, maxFollowers?: number) {
  const capSuffix = maxFollowers !== undefined ? `:max-followers-${maxFollowers}` : '';
  return `${REDIS_KEYS.CACHES.NEW_CREATORS}:${boardId}${capSuffix}` as const;
}

/** The board's user ids, read from the database: the entry `getNewCreatorUserIds` caches. */
async function queryNewCreatorUserIds(boardId: string, maxFollowers?: number) {
  const capped = maxFollowers !== undefined;
  const marker = await dbRead.keyValue.findUnique({
    where: { key: leaderboardPopulatedKey(boardId) },
  });
  const populatedDate = typeof marker?.value === 'string' ? marker.value : null;

  const results = await dbRead.$queryRaw<{ userId: number }[]>`
    SELECT lr."userId"
    FROM "LeaderboardResult" lr
    ${
      capped
        ? Prisma.sql`LEFT JOIN "UserMetric" um ON um."userId" = lr."userId" AND um.timeframe = 'AllTime'`
        : Prisma.empty
    }
    WHERE lr."leaderboardId" = ${boardId}
      AND lr.date = COALESCE(
        ${populatedDate}::date,
        (SELECT MAX(date) FROM "LeaderboardResult" WHERE "leaderboardId" = ${boardId})
      )
      ${capped ? Prisma.sql`AND COALESCE(um."followerCount", 0) < ${maxFollowers}` : Prisma.empty}
    ORDER BY lr.position
    LIMIT ${FEED_CREATOR_LIMIT}
  `;

  return results.map((r) => r.userId);
}

/**
 * The models boards, `getNewCreatorBoardId('models', <sfw domain>)` and `('models', red)`: the boards
 * whose uncapped feed entries model.getAll's `newCreators` reads (held to BOARD_IDS by a test).
 */
export const MODEL_NEW_CREATOR_BOARDS = ['new_creators', 'new_creators-red'] as const;

/**
 * The images boards, `getNewCreatorBoardId('images', <sfw domain>)` and `('images', red)`: the boards
 * whose uncapped feed entries image.getInfinite's (and the post feed's) `newCreators` reads (held to
 * BOARD_IDS by a test).
 */
export const IMAGE_NEW_CREATOR_BOARDS = ['images-new', 'images-new-red'] as const;

/** Every board whose uncapped feed entry the `model-feed-cache-writers` job keeps fresh. */
export const FEED_NEW_CREATOR_BOARDS = [
  ...MODEL_NEW_CREATOR_BOARDS,
  ...IMAGE_NEW_CREATOR_BOARDS,
] as const;
export type FeedNewCreatorBoard = (typeof FEED_NEW_CREATOR_BOARDS)[number];

/**
 * Rebuild one board's uncapped feed entry now (`packed:caches:new-creators:<board>`), as
 * `getNewCreatorUserIds({ entity })`'s own refill writes it with no `maxFollowers`: same key, same
 * query, same `{ data, cachedAt }` entry and TTL, same refresh lock (`refillFetchThroughCache`). The
 * Go feed service reads these for model.getAll's and image.getInfinite's `newCreators` and hands a
 * missing or expired one back; the `model-feed-cache-writers` job calls this so they stay fresh
 * without a Node read.
 */
export function refreshNewCreatorBoard(
  boardId: FeedNewCreatorBoard
): Promise<FetchThroughRefillOutcome> {
  return refillFetchThroughCache(
    newCreatorsCacheKey(boardId),
    () => queryNewCreatorUserIds(boardId),
    { ttl: NEW_CREATORS_TTL }
  );
}
