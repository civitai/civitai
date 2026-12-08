import { describe, expect, it } from 'vitest';
import {
  computeNextMilestoneTarget,
  DEFAULT_PACE_KNOBS,
  type NextMilestoneTargetInput,
} from '~/server/events/tree-farm/milestone-pace';
import { resolvePaceKnobs } from '~/server/events/tree-farm/tuning';
import {
  TREE_FARM_2026_ENDS_AT as ENDS_AT,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';

const HOUR = 60 * 60 * 1000;
const at = (hours: number) => new Date(START.getTime() + hours * HOUR);
const input = (over: Partial<NextMilestoneTargetInput> & { hours: number }) => {
  const { hours, ...rest } = over;
  return {
    shipped: 0,
    shippedLast48h: 0,
    hoursSinceStart: hours,
    now: at(hours),
    rungsRemaining: 5,
    prevTarget: 50,
    prevPrevTarget: 0,
    ...rest,
  };
};

describe('computeNextMilestoneTarget', () => {
  // Worked example from the manual pacing procedure: 399 shipped, 299 in the last 48 h, two days in,
  // five rungs left. By hand it is 1007; the procedure rounded up to 1010, the nearest-100 step gives 1000.
  it('reproduces the worked example from the manual procedure', () => {
    const result = computeNextMilestoneTarget(
      input({ hours: 48, shipped: 399, shippedLast48h: 299, prevTarget: 250, prevPrevTarget: 50 })
    );
    expect(result?.perDay).toBeCloseTo(149.5);
    expect(result?.daysForNext).toBeCloseTo(20 / 5 + 8 / 24 / 5);
    expect(result?.raw).toBeCloseTo(1007, 0);
    expect(result?.at).toBe(1000);
  });

  it('caps the jump at four times the previous gap', () => {
    // The worked example straight after the 50-tree first rung: the cap, 50 + 4 * 50, decides.
    const result = computeNextMilestoneTarget(
      input({ hours: 48, shipped: 399, shippedLast48h: 299, prevTarget: 50, prevPrevTarget: 0 })
    );
    expect(result?.cap).toBe(250);
    // Shipping already passed the cap: the floor wins, so the rung never opens on the spot.
    expect(result?.at).toBe(425);
  });

  it('measures pace since the start when that is shorter than the window', () => {
    // 60 trees in 12 h is 120/day, not 60 trees over a 48 h window (30/day).
    const result = computeNextMilestoneTarget(
      input({ hours: 12, shipped: 60, shippedLast48h: 60, prevTarget: 50 })
    );
    expect(result?.windowHours).toBe(12);
    expect(result?.perDay).toBeCloseTo(120);
  });

  it('keeps at least ten trees of runway with no pace, and stays above the previous target', () => {
    expect(computeNextMilestoneTarget(input({ hours: 100, shipped: 52 }))?.at).toBe(70);
    // A rung opened by hand below its target: the next one still lands above that target.
    expect(
      computeNextMilestoneTarget(input({ hours: 100, shipped: 40, prevTarget: 177 }))?.at
    ).toBe(200);
  });

  it('rounds to 10 under 100, 25 under 500, 50 under 1,000 and 100 above', () => {
    // No pace, so raw is the shipped count and the floor (+10) is what gets rounded.
    const round = (shipped: number) =>
      computeNextMilestoneTarget(input({ hours: 100, shipped, prevTarget: 1, prevPrevTarget: 0 }))
        ?.at;
    expect([round(73), round(203), round(633), round(1263)]).toEqual([90, 225, 650, 1300]);
  });

  it('gives nothing once the event has ended or no rung is left', () => {
    const ended = (ENDS_AT.getTime() - START.getTime()) / HOUR;
    expect(computeNextMilestoneTarget(input({ hours: ended, shipped: 900 }))).toBeNull();
    expect(computeNextMilestoneTarget(input({ hours: 48, rungsRemaining: 0 }))).toBeNull();
  });
});

describe('pace knobs', () => {
  const worked = input({
    hours: 72,
    shipped: 399,
    shippedLast48h: 299,
    prevTarget: 250,
    prevPrevTarget: 50,
  });

  it('each knob moves the target off the default', () => {
    const at = (knobs: Partial<typeof DEFAULT_PACE_KNOBS>) =>
      computeNextMilestoneTarget(worked, { ...DEFAULT_PACE_KNOBS, ...knobs })?.at;
    // Raw 977: 399 + 149.5/day over 19.3 days / 5 rungs.
    expect(at({})).toBe(1000);
    // The same 299 trees over 72 h instead of 48: a slower pace.
    expect(at({ windowHours: 72 })).toBe(800);
    // Cap 250 + 1 * 200.
    expect(at({ capGapMultiplier: 1 })).toBe(450);
    // Floor 399 + 700 is above the raw 977.
    expect(at({ floorMargin: 700 })).toBe(1100);
    expect(at({ roundingSteps: [{ below: Infinity, step: 7 }] })).toBe(980);
  });

  it('keeps every valid stored knob and falls back per field on a bad one', () => {
    expect(resolvePaceKnobs(null)).toEqual(DEFAULT_PACE_KNOBS);
    expect(
      resolvePaceKnobs({
        windowHours: 24,
        capGapMultiplier: -1,
        floorMargin: '5',
        roundingSteps: [
          { below: 500, step: 10 },
          { below: 100, step: 5 },
        ],
      })
    ).toEqual({ ...DEFAULT_PACE_KNOBS, windowHours: 24 });
  });
});
