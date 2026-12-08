import {
  TREE_FARM_2026_ENDS_AT,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';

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

export type PaceKnobs = {
  windowHours: number;
  capGapMultiplier: number;
  floorMargin: number;
  /** Ascending by `below`; a value past the last `below` uses the last step. */
  roundingSteps: readonly { below: number; step: number }[];
};

export const DEFAULT_PACE_KNOBS: PaceKnobs = {
  windowHours: PACE_WINDOW_HOURS,
  capGapMultiplier: PACE_CAP_GAP_MULTIPLIER,
  floorMargin: PACE_FLOOR_MARGIN,
  roundingSteps: PACE_ROUNDING_STEPS,
};

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const stepFor = (steps: PaceKnobs['roundingSteps'], value: number) =>
  steps.find((s) => value < s.below)?.step ?? steps.at(-1)!.step;

export type NextMilestoneTargetInput = {
  shipped: number;
  /** Trees shipped in the pace window: since max(start, now - windowHours). */
  shippedInWindow: number;
  hoursSinceStart: number;
  now: Date;
  /** Rungs not yet opened, the one being set included. */
  rungsRemaining: number;
  /** The last target set, and the one before it (0 when there is none). */
  prevTarget: number;
  prevPrevTarget: number;
};

/**
 * The next rung's target: the shipped count plus the current pace over this rung's share of the days
 * left. Null once the event has ended or no rung is left. Returns the working for the log.
 */
export function computeNextMilestoneTarget(
  input: NextMilestoneTargetInput,
  knobs: PaceKnobs = DEFAULT_PACE_KNOBS
) {
  const { shipped, shippedInWindow, hoursSinceStart, now, rungsRemaining } = input;
  const { prevTarget, prevPrevTarget } = input;
  const daysLeft = (TREE_FARM_2026_ENDS_AT.getTime() - now.getTime()) / DAY_MS;
  if (daysLeft <= 0 || rungsRemaining <= 0) return null;

  const windowHours = Math.min(knobs.windowHours, Math.max(0, hoursSinceStart));
  const perDay = windowHours > 0 ? shippedInWindow / (windowHours / 24) : 0;
  const daysForNext = daysLeft / rungsRemaining;
  const raw = shipped + perDay * daysForNext;
  // prevTarget is in the floor because a rung opened by hand can still be below its own target.
  const floor = Math.max(shipped, prevTarget) + knobs.floorMargin;
  const cap = prevTarget + knobs.capGapMultiplier * (prevTarget - prevPrevTarget);
  const bounded = Math.max(floor, Math.min(raw, cap));

  const step = (value: number) => stepFor(knobs.roundingSteps, value);
  let at = Math.round(bounded / step(bounded)) * step(bounded);
  while (at < floor) at += step(at);

  return { at, perDay, windowHours, daysLeft, daysForNext, raw, floor, cap };
}

export const hoursSinceTreeFarmStart = (now: Date) =>
  (now.getTime() - TREE_FARM_2026_STARTS_AT.getTime()) / HOUR_MS;

export const paceWindowStart = (now: Date, windowHours = PACE_WINDOW_HOURS) =>
  new Date(Math.max(TREE_FARM_2026_STARTS_AT.getTime(), now.getTime() - windowHours * HOUR_MS));
