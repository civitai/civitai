import { DAILY } from './config';
import { addDays, daysBetween, isoWeekStart, utcDay, type Day } from './days';

export type StreakState = {
  streak: number;
  lastWatchDay: Day | null;
  shields: number;
  /** The Monday of the ISO week a shield was last granted for. */
  shieldWeek: Day;
};

export const newPlayerState = (today: Day): StreakState => ({
  streak: 0,
  lastWatchDay: null,
  shields: DAILY.startingShields,
  shieldWeek: isoWeekStart(today),
});

/** Lazy grant: one per elapsed ISO week, capped at `cap`; a count above it (rank dropped) is trimmed down. */
export function grantWeeklyShield(state: StreakState, today: Day, cap: number): StreakState {
  const week = isoWeekStart(today);
  const weeks = Math.floor(daysBetween(state.shieldWeek, week) / 7);
  if (weeks <= 0) return state.shields > cap ? { ...state, shields: cap } : state;
  return {
    ...state,
    shields: Math.min(cap, state.shields + weeks),
    shieldWeek: week,
  };
}

export type Advanced = StreakState & { shieldUsed: boolean };

/**
 * Applies a completed Watch on `today`. Shields are spent here, not when the day is missed: a player
 * who never returns keeps theirs, and one granted by the new week can still cover yesterday.
 */
export function advanceStreak(before: StreakState, today: Day, cap: number): Advanced {
  const state = grantWeeklyShield(before, today, cap);
  if (state.lastWatchDay === null) {
    return { ...state, streak: 1, lastWatchDay: today, shieldUsed: false };
  }
  const missed = daysBetween(state.lastWatchDay, today) - 1;
  if (missed <= 0)
    return { ...state, streak: state.streak + 1, lastWatchDay: today, shieldUsed: false };
  if (missed === 1 && state.shields > 0) {
    return {
      ...state,
      streak: state.streak + 1,
      lastWatchDay: today,
      shields: state.shields - 1,
      shieldUsed: true,
    };
  }
  return { ...state, streak: 1, lastWatchDay: today, shieldUsed: false };
}

/** The streak as the player would see it today, before they finish today's Watch. */
export function liveStreak(before: StreakState, today: Day, cap: number): number {
  if (before.lastWatchDay === null) return 0;
  const state = grantWeeklyShield(before, today, cap);
  const missed = daysBetween(before.lastWatchDay, today) - 1;
  if (missed <= 0) return state.streak;
  return missed === 1 && state.shields > 0 ? state.streak : 0;
}

/**
 * The latest missed day a shield carried the running streak over: a one-day gap between two of its Watches. `watched` is
 * the days with a standing Watch, newest first, starting at the streak's last Watch.
 */
export function shieldCoveredDay(watched: Day[], streak: number): Day | null {
  for (let i = 0; i + 1 < Math.min(watched.length, streak); i++) {
    const gap = daysBetween(watched[i + 1], watched[i]);
    if (gap === 2) return addDays(watched[i], -1);
    if (gap !== 1) return null;
  }
  return null;
}

/** A Watch completed before the career reset (`startAt`) no longer counts. */
export const watchStands = (completedAt: Date | null, startAt: Date) =>
  completedAt !== null && completedAt >= startAt;

/** A career reset ends the streak; shields are kept. */
export const voidStreak = (state: StreakState): StreakState => ({
  ...state,
  streak: 0,
  lastWatchDay: null,
});

/**
 * The streak a career reset has not ended: the last Watch must have been completed at or after `startAt`.
 * `lastWatchCompletedAt` only matters when the last Watch fell on the reset's own day, so callers may skip loading it otherwise.
 */
export function streakAfterReset(
  state: StreakState,
  startAt: Date,
  lastWatchCompletedAt: Date | null
): StreakState {
  if (!state.lastWatchDay) return state;
  const startDay = utcDay(startAt);
  if (state.lastWatchDay > startDay) return state;
  if (state.lastWatchDay < startDay) return voidStreak(state);
  return lastWatchCompletedAt !== null && !watchStands(lastWatchCompletedAt, startAt)
    ? voidStreak(state)
    : state;
}

/** Whether a shield would keep the streak alive if today's Watch is missed. */
export function shieldCoversToday(state: StreakState, today: Day, cap: number): boolean {
  if (liveStreak(state, today, cap) === 0 || state.lastWatchDay === null) return false;
  return (
    daysBetween(state.lastWatchDay, today) === 1 && grantWeeklyShield(state, today, cap).shields > 0
  );
}
