import { sql, type Kysely, type SqlBool, type Transaction } from 'kysely';
import { isReportRowSql } from '@civitai/db/knights';
import { utc } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { DAILY, dailyGoldCapFor, goldWithinCap, shieldCapFor, streakBonusGold } from './config';
import { addDays, dayLabel, dayStart, nextDayStart, utcDay, type Day } from './days';
import {
  advanceStreak,
  grantWeeklyShield,
  liveStreak,
  newPlayerState,
  shieldCoveredDay,
  shieldCoversToday,
  streakAfterReset,
  watchStands,
  type StreakState,
} from './streak';
import { grantStreakBadges } from './streak-badges';

type Executor = Kysely<DB> | Transaction<DB>;

const dateOf = (day: Day) => sql<Date>`${day}::date`;

const KEEPER_STATE = [
  'streak',
  'shields',
  sql<string | null>`"lastWatchDay"::text`.as('lastWatchDay'),
  sql<string>`"shieldWeek"::text`.as('shieldWeek'),
] as const;

async function readKeeper(
  db: Executor,
  playerId: number,
  lock = false
): Promise<StreakState | null> {
  let query = db.selectFrom('KnightsPlayer').select(KEEPER_STATE).where('playerId', '=', playerId);
  if (lock) query = query.forUpdate();
  return (await query.executeTakeFirst()) ?? null;
}

async function startAtOf(db: Executor, playerId: number): Promise<Date> {
  const player = await db
    .selectFrom('NewOrderPlayer')
    .select('startAt')
    .where('userId', '=', playerId)
    .executeTakeFirst();
  return player?.startAt ?? new Date(0);
}

/**
 * The streak a career reset has not ended. Everything recorded before `startAt` is void: the last
 * Watch must have been completed at or after it. Shields survive the reset.
 */
async function readStreakState(
  db: Executor,
  playerId: number,
  startAt: Date,
  lock = false
): Promise<StreakState | null> {
  const state = await readKeeper(db, playerId, lock);
  if (!state?.lastWatchDay) return state;
  const onResetDay = state.lastWatchDay === utcDay(startAt);
  const last = onResetDay
    ? await db
        .selectFrom('KnightsPlayerDay')
        .select('watchCompletedAt')
        .where('playerId', '=', playerId)
        .where('day', '=', dateOf(state.lastWatchDay))
        .executeTakeFirst()
    : undefined;
  return streakAfterReset(state, startAt, last?.watchCompletedAt ?? null);
}

/**
 * Votes that count toward today's Watch when a reset happened earlier today; null when today is
 * entirely after the reset and the day row's own counter is right.
 */
async function votesSinceMidDayReset(
  db: Executor,
  playerId: number,
  today: Day,
  startAt: Date
): Promise<number | null> {
  if (startAt <= dayStart(today)) return null;
  const counted = await db
    .selectFrom('KnightsVote')
    .select(sql<string>`count(*)`.as('n'))
    .where('playerId', '=', playerId)
    .where('createdAt', '>=', utc(startAt))
    .where('createdAt', '<', utc(nextDayStart(today)))
    .where(sql<SqlBool>`NOT ${isReportRowSql}`)
    .executeTakeFirstOrThrow();
  return Number(counted.n);
}

export async function ensureKeeper(trx: Executor, playerId: number, today: Day) {
  const fresh = newPlayerState(today);
  await trx
    .insertInto('KnightsPlayer')
    .values({ playerId, shields: fresh.shields, shieldWeek: dateOf(fresh.shieldWeek) })
    .onConflict((oc) => oc.column('playerId').doNothing())
    .execute();
}

/**
 * Shields after the week's grant, under the KnightsPlayer row lock. Lock the player's NewOrderPlayer row first, as the
 * vote path does. Persist with `saveShields`.
 */
export async function lockShields(
  trx: Executor,
  { playerId, rank, now }: { playerId: number; rank: string; now: Date }
): Promise<StreakState> {
  const today = utcDay(now);
  await ensureKeeper(trx, playerId, today);
  const stored = (await readKeeper(trx, playerId, true)) ?? newPlayerState(today);
  return grantWeeklyShield(stored, today, shieldCapFor(rank));
}

/** Shields held now, after the week's grant. No lock. */
export async function heldShields(
  db: Executor,
  { playerId, rank, now }: { playerId: number; rank: string; now: Date }
): Promise<number> {
  const today = utcDay(now);
  const stored = (await readKeeper(db, playerId)) ?? newPlayerState(today);
  return grantWeeklyShield(stored, today, shieldCapFor(rank)).shields;
}

export async function saveShields(trx: Executor, playerId: number, state: StreakState) {
  await trx
    .updateTable('KnightsPlayer')
    .set({ shields: state.shields, shieldWeek: dateOf(state.shieldWeek) })
    .where('playerId', '=', playerId)
    .execute();
}

/** Adds one bought shield; false at the rank's cap. */
export async function grantShield(
  trx: Executor,
  player: { playerId: number; rank: string; now: Date }
): Promise<boolean> {
  const state = await lockShields(trx, player);
  if (state.shields >= shieldCapFor(player.rank)) return false;
  await saveShields(trx, player.playerId, { ...state, shields: state.shields + 1 });
  return true;
}

/** Spends one shield to block a failed skill check's smite. False when none is held. */
export async function spendShield(
  trx: Executor,
  player: { playerId: number; rank: string; now: Date }
): Promise<boolean> {
  const state = await lockShields(trx, player);
  if (state.shields <= 0) return false;
  await saveShields(trx, player.playerId, { ...state, shields: state.shields - 1 });
  return true;
}

async function completeWatch(
  trx: Executor,
  playerId: number,
  today: Day,
  startAt: Date,
  rank: string
): Promise<number> {
  const before = (await readStreakState(trx, playerId, startAt, true)) ?? newPlayerState(today);
  const { shieldUsed: _spent, ...after } = advanceStreak(before, today, shieldCapFor(rank));
  await trx
    .updateTable('KnightsPlayer')
    .set({
      streak: after.streak,
      shields: after.shields,
      lastWatchDay: dateOf(today),
      shieldWeek: dateOf(after.shieldWeek),
    })
    .where('playerId', '=', playerId)
    .execute();
  await grantStreakBadges(trx, playerId, after.streak);
  return streakBonusGold(after.streak);
}

export type DayRecord = { gold: number; bonus: number; watchCompleted: boolean };

/**
 * Counts one vote into the player's UTC day: clamps its gold to the player's daily cap (by level, floored at their rank's first level) and, on the
 * vote that completes the Watch, advances the streak and prices the bonus. Only votes since `startAt`
 * (the last career reset) count toward the Watch; the cap counts the whole day's gold.
 *
 * Call only after this transaction has locked the player's NewOrderPlayer row: that lock serialises one player's concurrent votes, so the day row cannot be overspent or complete twice.
 */
export async function recordVoteDay(
  trx: Executor,
  {
    playerId,
    rank,
    level,
    gold,
    now,
    startAt,
  }: { playerId: number; rank: string; level: number; gold: number; now: Date; startAt: Date }
): Promise<DayRecord> {
  const today = utcDay(now);
  await ensureKeeper(trx, playerId, today);
  await trx
    .insertInto('KnightsPlayerDay')
    .values({ playerId, day: dateOf(today) })
    .onConflict((oc) => oc.columns(['playerId', 'day']).doNothing())
    .execute();
  const row = await trx
    .selectFrom('KnightsPlayerDay')
    .select(['votes', 'goldRecorded', 'watchCompletedAt'])
    .where('playerId', '=', playerId)
    .where('day', '=', dateOf(today))
    .forUpdate()
    .executeTakeFirstOrThrow();

  const recorded = goldWithinCap(dailyGoldCapFor(rank, level), row.goldRecorded, gold);
  const votes = (await votesSinceMidDayReset(trx, playerId, today, startAt)) ?? row.votes + 1;
  const watchCompleted = !watchStands(row.watchCompletedAt, startAt) && votes >= DAILY.watchSize;
  const bonus = watchCompleted ? await completeWatch(trx, playerId, today, startAt, rank) : 0;

  await trx
    .updateTable('KnightsPlayerDay')
    .set({
      votes,
      goldRecorded: row.goldRecorded + recorded,
      ...(watchCompleted ? { watchCompletedAt: utc(now), bonusGold: bonus } : {}),
    })
    .where('playerId', '=', playerId)
    .where('day', '=', dateOf(today))
    .execute();
  return { gold: recorded, bonus, watchCompleted };
}

export type DailyStatus = {
  votes: number;
  watchSize: number;
  watchDone: boolean;
  goldRecorded: number;
  goldCap: number;
  capReached: boolean;
  streak: number;
  shields: number;
  maxShields: number;
  /** Missing today would still leave the streak alive, because a shield will cover it. */
  shieldCoversToday: boolean;
  /** The missed day a shield carried the running streak over in the last week ("yesterday", "on Dec 5"), if any. */
  shieldCovered: string | null;
  /** Paid when today's Watch completes; what was paid once it has. */
  bonusGold: number;
  /** Names today's Watch in this career: a new day or a career reset starts a new one. */
  watch: string;
};

const SHIELD_COVER_SHOWN_DAYS = 7;

/** Derived, not stored: a one-day gap inside the running streak is a day a shield covered. */
async function shieldCoveredLabel(
  db: Executor,
  {
    playerId,
    today,
    startAt,
    streak,
  }: { playerId: number; today: Day; startAt: Date; streak: number }
): Promise<string | null> {
  if (streak < 2) return null;
  const since = addDays(today, -SHIELD_COVER_SHOWN_DAYS);
  const rows = await db
    .selectFrom('KnightsPlayerDay')
    .select(sql<string>`day::text`.as('day'))
    .where('playerId', '=', playerId)
    .where('day', '>=', dateOf(addDays(since, -1)))
    // `watchStands` in SQL: a Watch completed before the career reset does not count.
    .where('watchCompletedAt', '>=', utc(startAt))
    .orderBy('day', 'desc')
    .execute();
  const covered = shieldCoveredDay(
    rows.map((row) => row.day),
    streak
  );
  return covered && covered >= since ? dayLabel(covered, today) : null;
}

export async function getDailyStatus(
  db: Executor,
  { playerId, rank, level, now }: { playerId: number; rank: string; level: number; now: Date }
): Promise<DailyStatus> {
  const today = utcDay(now);
  const startAt = await startAtOf(db, playerId);
  const [row, stored, sinceReset] = await Promise.all([
    db
      .selectFrom('KnightsPlayerDay')
      .select(['votes', 'goldRecorded', 'watchCompletedAt', 'bonusGold'])
      .where('playerId', '=', playerId)
      .where('day', '=', dateOf(today))
      .executeTakeFirst(),
    readStreakState(db, playerId, startAt),
    votesSinceMidDayReset(db, playerId, today, startAt),
  ]);
  const state = stored ?? newPlayerState(today);
  const cap = shieldCapFor(rank);
  const watchDone = watchStands(row?.watchCompletedAt ?? null, startAt);
  const goldCap = dailyGoldCapFor(rank, level);
  const goldRecorded = row?.goldRecorded ?? 0;
  const streak = liveStreak(state, today, cap);
  const shieldCovered = await shieldCoveredLabel(db, { playerId, today, startAt, streak });

  return {
    votes: sinceReset ?? row?.votes ?? 0,
    watchSize: DAILY.watchSize,
    watchDone,
    goldRecorded,
    goldCap,
    capReached: goldCap > 0 && goldRecorded >= goldCap,
    streak,
    shields: grantWeeklyShield(state, today, cap).shields,
    maxShields: cap,
    shieldCoversToday: shieldCoversToday(state, today, cap),
    shieldCovered,
    bonusGold:
      watchDone && row ? row.bonusGold : streakBonusGold(advanceStreak(state, today, cap).streak),
    watch: `${today}:${startAt.toISOString()}`,
  };
}

export type Recap = {
  day: Day;
  /** "yesterday", "on Oct 26" */
  when: string;
  cast: number;
  confirmed: number;
  /** Settled votes with a verdict; the denominator of `accuracy`. */
  graded: number;
  accuracy: number | null;
  goldEarned: number;
  /** Votes without a verdict, `cast - graded`; pending or settled inconclusive, so the buckets add up to `cast`. */
  pending: number;
  /** The Watch bonus paid that day, apart from the vote gold in `goldEarned`. */
  streakBonus: number;
};

type RecapState = { optedOut: boolean; dismissedToday: boolean };

async function readRecapState(db: Executor, playerId: number, today: Day): Promise<RecapState> {
  const keeper = await db
    .selectFrom('KnightsPlayer')
    .select([sql<string | null>`"recapDismissedFor"::text`.as('dismissed'), 'recapPopupOptOut'])
    .where('playerId', '=', playerId)
    .executeTakeFirst();
  return {
    optedOut: keeper?.recapPopupOptOut ?? false,
    dismissedToday: keeper?.dismissed === today,
  };
}

/** What the header needs for its recap button, from one cheap read: `hasHistory` is a play day since the last reset before today. */
export async function getRecapState(
  db: Executor,
  { playerId, now }: { playerId: number; now: Date }
): Promise<RecapState & { hasHistory: boolean }> {
  const today = utcDay(now);
  const startAt = await startAtOf(db, playerId);
  const [state, played] = await Promise.all([
    readRecapState(db, playerId, today),
    db
      .selectFrom('KnightsPlayerDay')
      .select('day')
      .where('playerId', '=', playerId)
      .where('day', '<', dateOf(today))
      .where('day', '>=', dateOf(utcDay(startAt)))
      .where('votes', '>', 0)
      .limit(1)
      .executeTakeFirst(),
  ]);
  return { ...state, hasHistory: !!played };
}

/** The recap the daily popup shows: null once dismissed today or when the player opted out of the popup. */
export async function getRecap(
  db: Executor,
  { playerId, now }: { playerId: number; now: Date }
): Promise<Recap | null> {
  const state = await readRecapState(db, playerId, utcDay(now));
  if (state.dismissedToday || state.optedOut) return null;
  return findRecap(db, { playerId, now });
}

/** The player's last play day since their last career reset and before today, whatever was dismissed. */
export async function findRecap(
  db: Executor,
  { playerId, now }: { playerId: number; now: Date }
): Promise<Recap | null> {
  const today = utcDay(now);
  const startAt = await startAtOf(db, playerId);
  // A day row's counter can hold only votes from before a reset, so look back until a day has votes since it.
  for (let before = today; ; ) {
    const last = await db
      .selectFrom('KnightsPlayerDay')
      .select([sql<string>`"day"::text`.as('day'), 'bonusGold', 'watchCompletedAt'])
      .where('playerId', '=', playerId)
      .where('day', '<', dateOf(before))
      .where('day', '>=', dateOf(utcDay(startAt)))
      .where('votes', '>', 0)
      .orderBy('day', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!last) return null;
    before = last.day;

    const from = new Date(Math.max(dayStart(last.day).getTime(), startAt.getTime()));
    const totals = await db
      .selectFrom('KnightsVote')
      .select([
        sql<string>`count(*)`.as('cast'),
        sql<string>`count(*) filter (where "settledAt" is not null and "verdict" = 'correct')`.as(
          'confirmed'
        ),
        sql<string>`count(*) filter (where "settledAt" is not null and "verdict" = 'failed')`.as(
          'failed'
        ),
        sql<string>`coalesce(sum("gold") filter (where "settledAt" is not null and "verdict" = 'correct'), 0)`.as(
          'gold'
        ),
      ])
      .where('playerId', '=', playerId)
      .where('createdAt', '>=', utc(from))
      .where('createdAt', '<', utc(nextDayStart(last.day)))
      // An undecided report is no judgment, and a reported skill check has no row: counting one would tell them apart.
      .where(
        sql<SqlBool>`(NOT ${isReportRowSql} OR ("settledAt" IS NOT NULL AND "verdict" IN ('correct', 'failed')))`
      )
      .executeTakeFirstOrThrow();

    const cast = Number(totals.cast);
    if (cast === 0) continue;
    const confirmed = Number(totals.confirmed);
    const graded = confirmed + Number(totals.failed);
    return {
      day: last.day,
      when: dayLabel(last.day, today),
      cast,
      confirmed,
      graded,
      accuracy: graded > 0 ? confirmed / graded : null,
      goldEarned: Number(totals.gold),
      // Whatever has no verdict: still pending, or settled without one (a hidden check with no answer).
      pending: cast - graded,
      streakBonus: watchStands(last.watchCompletedAt, startAt) ? last.bonusGold : 0,
    };
  }
}

/** Dismisses today's recap; `optOut`, when given, also sets whether the daily popup opens at all. */
export async function dismissRecap(
  db: Executor,
  { playerId, now, optOut }: { playerId: number; now: Date; optOut?: boolean }
): Promise<void> {
  const today = utcDay(now);
  const fresh = newPlayerState(today);
  const optOutSet = optOut === undefined ? {} : { recapPopupOptOut: optOut };
  await db
    .insertInto('KnightsPlayer')
    .values({
      playerId,
      shields: fresh.shields,
      shieldWeek: dateOf(fresh.shieldWeek),
      recapDismissedFor: dateOf(today),
      ...optOutSet,
    })
    .onConflict((oc) =>
      oc.column('playerId').doUpdateSet({ recapDismissedFor: dateOf(today), ...optOutSet })
    )
    .execute();
}
