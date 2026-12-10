import { describe, expect, it } from 'vitest';
import {
  ornamentMaxScaleFor,
  resolveOrnamentScale,
} from '~/server/events/tree-farm/ornament-scale';
import {
  TREE_FARM_2026_EVENT,
  TREE_ORNAMENT_SCALE,
} from '~/shared/constants/treefarm2026.constants';
import {
  STICKER_PLACEMENT_MAX_SCALE,
  STICKER_PLACEMENT_MIN_SCALE,
} from '~/shared/utils/sticker-placement';

// The KeyValue row is hand-edited JSON: placeOrnament refuses above `max`, and a hang starts at `default`.
describe('resolveOrnamentScale', () => {
  it('uses the compiled sizes with no row, or a row that does not parse', () => {
    expect(resolveOrnamentScale(undefined)).toEqual(TREE_ORNAMENT_SCALE);
    expect(resolveOrnamentScale({ default: '0.2' })).toEqual(TREE_ORNAMENT_SCALE);
  });

  it('takes the row when it is in bounds', () => {
    expect(resolveOrnamentScale({ default: 0.1, max: 0.2 })).toEqual({ default: 0.1, max: 0.2 });
  });

  it('keeps the max inside the sticker bounds and the default under the max', () => {
    expect(resolveOrnamentScale({ max: 5 }).max).toBe(STICKER_PLACEMENT_MAX_SCALE);
    expect(resolveOrnamentScale({ default: 0.3, max: 0.12 })).toEqual({ default: 0.12, max: 0.12 });
    expect(resolveOrnamentScale({ max: 0.06 })).toEqual({ default: 0.06, max: 0.06 });
    expect(resolveOrnamentScale({ default: 0 }).default).toBe(STICKER_PLACEMENT_MIN_SCALE);
  });
});

// placeOrnament refuses above this; the tray, drag-out and handles cap at the same value.
describe('ornamentMaxScaleFor', () => {
  const ornament = (contentScale: number) => ({
    event: TREE_FARM_2026_EVENT,
    ornament: true,
    contentScale,
  });

  it("divides the tree's max by the ornament's art size", () => {
    expect(ornamentMaxScaleFor(0.2, ornament(0.5))).toBeCloseTo(0.4);
    expect(ornamentMaxScaleFor(0.2, ornament(1.5))).toBeCloseTo(0.2 / 1.5);
  });

  it('keeps the plain max for a sticker that is not an ornament, or has no measurement', () => {
    expect(ornamentMaxScaleFor(0.2, { contentScale: 0.5 })).toBe(0.2);
    expect(ornamentMaxScaleFor(0.2, { event: TREE_FARM_2026_EVENT, ornament: true })).toBe(0.2);
  });
});
