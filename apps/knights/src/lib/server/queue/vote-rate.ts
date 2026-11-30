import type { Kysely, Transaction } from 'kysely';
import { utc } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { dayStart, nextDayStart, utcDay } from '../daily/days';

export type VoteLimit = { windowSeconds: number; max: number };

/** The day window counts the UTC day, the one the gold cap resets on, so a trip ends at the next UTC midnight. */
export const DAY_WINDOW_SECONDS = 86400;

/** The start of the count a window covers at `now`, and when a trip of it ends given the vote that filled it. */
export function windowSpan(windowSeconds: number, now: Date) {
  if (windowSeconds === DAY_WINDOW_SECONDS) {
    const day = utcDay(now);
    const end = nextDayStart(day);
    return { since: dayStart(day), endOf: () => end };
  }
  return {
    since: new Date(now.getTime() - windowSeconds * 1000),
    endOf: (filling: Date) => new Date(filling.getTime() + windowSeconds * 1000),
  };
}

/** A player may cast at most `max` votes in any trailing `windowSeconds` (the day window: in the UTC day); the tightest window decides. */
export const VOTE_LIMITS: readonly VoteLimit[] = [
  { windowSeconds: 60, max: 40 },
  { windowSeconds: 3600, max: 600 },
  { windowSeconds: 86400, max: 3000 },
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
      const { since, endOf } = windowSpan(windowSeconds, now);
      const filling = await db
        .selectFrom('KnightsVote')
        .select('createdAt')
        .where('playerId', '=', playerId)
        .where('createdAt', windowSeconds === DAY_WINDOW_SECONDS ? '>=' : '>', utc(since))
        .orderBy('createdAt', 'desc')
        .offset(max - 1)
        .limit(1)
        .executeTakeFirst();
      return filling ? { until: endOf(filling.createdAt), windowSeconds } : null;
    })
  );
  return ends.reduce<{ until: Date; windowSeconds: number } | null>(
    (latest, end) => (end && (!latest || end.until > latest.until) ? end : latest),
    null
  );
}
