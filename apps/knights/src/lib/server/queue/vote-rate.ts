import { sql, type Kysely, type Transaction } from 'kysely';
import { NEW_ORDER_VOTE_LIMIT_DEFAULTS } from '@civitai/shared/new-order-config';
import { utc } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { dayStart, nextDayStart, utcDay } from '../daily/days';

export type VoteLimit = { windowSeconds: number; max: number };
/** The limits, or a read of the live ones that pacing waits for. */
export type VoteLimits = readonly VoteLimit[] | Promise<readonly VoteLimit[]>;

/** The limits a vote is paced by, none for a moderator. Read before the vote's transaction, which must not wait on Redis. */
export async function paceLimits(
  input: { isModerator?: boolean },
  deps: { voteLimits?: VoteLimits }
): Promise<readonly VoteLimit[] | undefined> {
  return input.isModerator ? undefined : await deps.voteLimits;
}

/** The day window counts the UTC day, the one the gold cap resets on, so a trip ends at the next UTC midnight. */
export const DAY_WINDOW_SECONDS = 86400;

const MINUTE_MS = 60_000;
/**
 * The old game's fixed pauses: filling a window stops voting for this long, counted from the vote that filled it. The
 * ledger and the vote gate both use it, so a pause lasts the same whichever of them catches the vote.
 */
const PAUSE_MS: Record<number, number> = { 60: 10 * MINUTE_MS, 3600: 60 * MINUTE_MS };
export const pauseMsOf = (windowSeconds: number) => PAUSE_MS[windowSeconds] ?? windowSeconds * 1000;

/**
 * Where the count for a window starts at `now` (`inclusive` says whether a vote at `since` counts) and when a trip ends,
 * given the vote that filled the window. `day` is set for the calendar-aligned day window: the UTC day it counts. The
 * ledger and the vote gate both take the day rule from here.
 */
export function windowSpan(windowSeconds: number, now: Date) {
  if (windowSeconds === DAY_WINDOW_SECONDS) {
    const day = utcDay(now);
    const end = nextDayStart(day);
    return { day, since: dayStart(day), inclusive: true, endOf: (_filling: Date) => end };
  }
  return {
    day: null,
    since: new Date(now.getTime() - windowSeconds * 1000),
    inclusive: false,
    endOf: (filling: Date) => new Date(filling.getTime() + pauseMsOf(windowSeconds)),
  };
}

/** A player may cast at most `max` votes in any trailing `windowSeconds` (the day window: in the UTC day); the tightest window decides. */
export const VOTE_LIMITS: readonly VoteLimit[] = [
  { windowSeconds: 60, max: NEW_ORDER_VOTE_LIMIT_DEFAULTS.perMinute },
  { windowSeconds: 3600, max: NEW_ORDER_VOTE_LIMIT_DEFAULTS.perHour },
  { windowSeconds: 86400, max: NEW_ORDER_VOTE_LIMIT_DEFAULTS.perDay },
];

/** When the player may vote again, or null if they may now. Derived from the vote ledger, so it needs no state and survives a restart. */
export async function voteLockUntil(
  db: Kysely<DB> | Transaction<DB>,
  playerId: number,
  now: Date,
  limits: readonly VoteLimit[]
): Promise<Date | null> {
  return (await voteLock(db, playerId, now, limits))?.until ?? null;
}

/** The ledger's pause: when it ends and the window whose end is the latest. */
export async function voteLock(
  db: Kysely<DB> | Transaction<DB>,
  playerId: number,
  now: Date,
  limits: readonly VoteLimit[]
): Promise<{ until: Date; windowSeconds: number } | null> {
  const ends = await Promise.all(
    limits.map(async ({ windowSeconds, max }) => {
      const { day, since, endOf } = windowSpan(windowSeconds, now);
      const filling = day
        ? await dayFilling(db, playerId, since, max)
        : await lastFilling(db, playerId, now, windowSeconds, max);
      return filling ? { until: endOf(filling), windowSeconds } : null;
    })
  );
  return ends.reduce<{ until: Date; windowSeconds: number } | null>(
    (latest, end) => (end && (!latest || end.until > latest.until) ? end : latest),
    null
  );
}

/** The vote that filled today's window, or null while it still has room. */
async function dayFilling(
  db: Kysely<DB> | Transaction<DB>,
  playerId: number,
  since: Date,
  max: number
): Promise<Date | null> {
  const filling = await db
    .selectFrom('KnightsVote')
    .select('createdAt')
    .where('playerId', '=', playerId)
    .where('createdAt', '>=', utc(since))
    .orderBy('createdAt', 'desc')
    .offset(max - 1)
    .limit(1)
    .executeTakeFirst();
  return filling?.createdAt ?? null;
}

/**
 * The latest vote recent enough to pause the player now that filled a trailing window: `max` votes within `windowSeconds`
 * of it. The pause outlasts the window, so the window looking back from `now` may already be empty.
 */
async function lastFilling(
  db: Kysely<DB> | Transaction<DB>,
  playerId: number,
  now: Date,
  windowSeconds: number,
  max: number
): Promise<Date | null> {
  const pausedSince = new Date(now.getTime() - pauseMsOf(windowSeconds));
  const readSince = new Date(pausedSince.getTime() - windowSeconds * 1000);
  const { rows } = await sql<{ createdAt: Date }>`
    SELECT "createdAt" FROM (
      SELECT "createdAt", lead("createdAt", ${
        max - 1
      }::int) OVER (ORDER BY "createdAt" DESC) AS "oldest"
      FROM "KnightsVote"
      WHERE "playerId" = ${playerId} AND "createdAt" > ${utc(readSince)}
    ) v
    WHERE "createdAt" > ${utc(pausedSince)}
      AND "oldest" > "createdAt" - ${windowSeconds}::int * interval '1 second'
    ORDER BY "createdAt" DESC
    LIMIT 1
  `.execute(db);
  return rows[0]?.createdAt ?? null;
}
