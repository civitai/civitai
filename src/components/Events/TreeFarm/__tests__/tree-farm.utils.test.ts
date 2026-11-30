import { describe, expect, it } from 'vitest';
import { formatCountdown, goalProgress, secondsUntil } from '../tree-farm.utils';

const rungs = [50, 150, 400].map((at) => ({ at, cosmetic: null }));

describe('goalProgress', () => {
  it('spaces rungs evenly and fills between neighbours', () => {
    expect(goalProgress(0, rungs).fraction).toBe(0);
    expect(goalProgress(50, rungs).fraction).toBeCloseTo(1 / 3);
    expect(goalProgress(100, rungs).fraction).toBeCloseTo(1 / 3 + 0.5 / 3);
    expect(goalProgress(400, rungs)).toMatchObject({ fraction: 1, next: null });
  });
  it('names the next rung and the distance to it', () => {
    expect(goalProgress(180, rungs)).toMatchObject({ remaining: 220, next: { at: 400 } });
  });
});

describe('countdown', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  it('counts down to shipsAt and never goes negative', () => {
    expect(secondsUntil(new Date('2026-12-01T00:00:58Z'), now)).toBe(58);
    expect(secondsUntil(new Date('2026-11-30T23:59:00Z'), now)).toBe(0);
  });
  it('is null with no ship time or before mount', () => {
    expect(secondsUntil(null, now)).toBeNull();
    expect(secondsUntil(new Date(), null)).toBeNull();
  });
  it('formats m:ss', () => expect(formatCountdown(65)).toBe('1:05'));
});
