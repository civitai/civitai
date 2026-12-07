import {
  TREE_FARM_2026_ENDS_AT,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';

// Pacing knobs, retuned after each unlock from the `tree-farm-target-auto-set` log.
/** Pace is trees shipped over this many trailing hours (or since the start, if shorter). */
export const PACE_WINDOW_HOURS = 48;
/** A target is at most the previous target plus this many times the previous gap. */
export const PACE_CAP_GAP_MULTIPLIER = 4;
/** A target is at least this many trees above the count it was set at. */
export const PACE_FLOOR_MARGIN = 10;
/** Round to the nearest `step` while the value is under `below`. */
export const PACE_ROUNDING_STEPS = [
  { below: 100, step: 10 },
  { below: 500, step: 25 },
  { below: 1000, step: 50 },
  { below: Infinity, step: 100 },
] as const;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const stepFor = (value: number) =>
  PACE_ROUNDING_STEPS.find((s) => value < s.below)?.step ?? PACE_ROUNDING_STEPS.at(-1)!.step;

export type NextMilestoneTargetInput = {
  /** Trees shipped since the start. */
  shipped: number;
  /** Trees shipped since max(start, now - PACE_WINDOW_HOURS). */
  shippedLast48h: number;
  hoursSinceStart: number;
  now: Date;
  /** Rungs not yet opened, the one being set included. */
  rungsRemaining: number;
  /** The last target set, and the one before it (0 when there is none). */
  prevTarget: number;
  prevPrevTarget: number;
};

/**
 * The next rung's target: where the trees shipped will be, at the current pace, once this rung's
 * share of the days left has passed. Null once the event has ended or no rung is left. Returns the
 * working alongside the target so the log can show how it was reached.
 */
export function computeNextMilestoneTarget(input: NextMilestoneTargetInput) {
  const { shipped, shippedLast48h, hoursSinceStart, now, rungsRemaining } = input;
  const { prevTarget, prevPrevTarget } = input;
  const daysLeft = (TREE_FARM_2026_ENDS_AT.getTime() - now.getTime()) / DAY_MS;
  if (daysLeft <= 0 || rungsRemaining <= 0) return null;

  const windowHours = Math.min(PACE_WINDOW_HOURS, Math.max(0, hoursSinceStart));
  const perDay = windowHours > 0 ? shippedLast48h / (windowHours / 24) : 0;
  const daysForNext = daysLeft / rungsRemaining;
  const raw = shipped + perDay * daysForNext;
  // Above the previous target too: a rung opened by hand can sit below its own target.
  const floor = Math.max(shipped, prevTarget) + PACE_FLOOR_MARGIN;
  const cap = prevTarget + PACE_CAP_GAP_MULTIPLIER * (prevTarget - prevPrevTarget);
  const bounded = Math.max(floor, Math.min(raw, cap));

  let at = Math.round(bounded / stepFor(bounded)) * stepFor(bounded);
  while (at < floor) at += stepFor(at);

  return { at, perDay, windowHours, daysLeft, daysForNext, raw, floor, cap };
}

/** Hours since the start at `now`, for the formula's pace window. */
export const hoursSinceTreeFarmStart = (now: Date) =>
  (now.getTime() - TREE_FARM_2026_STARTS_AT.getTime()) / HOUR_MS;

/** The start of the pace window at `now`: PACE_WINDOW_HOURS back, never before the start. */
export const paceWindowStart = (now: Date) =>
  new Date(
    Math.max(TREE_FARM_2026_STARTS_AT.getTime(), now.getTime() - PACE_WINDOW_HOURS * HOUR_MS)
  );
