import { sql, type Kysely, type SqlBool, type Transaction } from 'kysely';
import { isReportRowSql } from '@civitai/db/knights';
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
/** The old game's fixed pauses: a vote over a window's limit is refused and stops voting for this long. */
const PAUSE_MS: Record<number, number> = { 60: 10 * MINUTE_MS, 3600: 60 * MINUTE_MS };
export const pauseMsOf = (windowSeconds: number) => PAUSE_MS[windowSeconds] ?? windowSeconds * 1000;

/**
 * Where the count for a window starts at `now` (`inclusive` says whether a vote at `since` counts) and when a pause a vote
 * trips at `now` ends. `day` is set for the calendar-aligned day window: the UTC day it counts. The ledger and the vote
 * gate both take their rule from here.
 */
export function windowSpan(windowSeconds: number, now: Date) {
  if (windowSeconds === DAY_WINDOW_SECONDS) {
    const day = utcDay(now);
    return { day, since: dayStart(day), inclusive: true, until: nextDayStart(day) };
  }
  return {
    day: null,
    since: new Date(now.getTime() - windowSeconds * 1000),
    inclusive: false,
    until: new Date(now.getTime() + pauseMsOf(windowSeconds)),
  };
}

/** A player may cast at most `max` votes in any trailing `windowSeconds` (the day window: in the UTC day); the tightest window decides. */
export const VOTE_LIMITS: readonly VoteLimit[] = [
  { windowSeconds: 60, max: NEW_ORDER_VOTE_LIMIT_DEFAULTS.perMinute },
  { windowSeconds: 3600, max: NEW_ORDER_VOTE_LIMIT_DEFAULTS.perHour },
  { windowSeconds: 86400, max: NEW_ORDER_VOTE_LIMIT_DEFAULTS.perDay },
];

/** When a pause ends and the window that set it (null when unknown). */
export type Pause = { until: Date; windowSeconds: number | null };

/**
 * The pause a vote at `now` would trip, or null if it fits every window. A full window alone pauses nobody: only a vote
 * over it does. When it goes over several, the first in `limits` (the shortest) sets the pause, as in the vote gate.
 */
export async function overLimit(
  db: Kysely<DB> | Transaction<DB>,
  playerId: number,
  now: Date,
  limits: readonly VoteLimit[]
): Promise<Pause | null> {
  const pauses = await Promise.all(
    limits.map(async ({ windowSeconds, max }) => {
      const { since, inclusive, until } = windowSpan(windowSeconds, now);
      const full = await db
        .selectFrom('KnightsVote')
        .select('createdAt')
        .where('playerId', '=', playerId)
        .where('createdAt', inclusive ? '>=' : '>', utc(since))
        .where(sql<SqlBool>`NOT ${isReportRowSql}`)
        .orderBy('createdAt', 'desc')
        .offset(max - 1)
        .limit(1)
        .executeTakeFirst();
      return full ? { until, windowSeconds } : null;
    })
  );
  return pauses.find((pause) => pause !== null) ?? null;
}
