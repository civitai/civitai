import { describe, expect, it } from 'vitest';
import {
  canShowTreeImage,
  formatCountdown,
  goalProgress,
  nextOrnament,
  ornamentTray,
  secondsUntil,
} from '../tree-farm.utils';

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
    // Rounds up, so a fraction left never shows 0:00.
    expect(secondsUntil(new Date('2026-12-01T00:00:58.400Z'), now)).toBe(59);
  });
  it('is null with no ship time or before mount', () => {
    expect(secondsUntil(null, now)).toBeNull();
    expect(secondsUntil(new Date(), null)).toBeNull();
  });
  it('formats m:ss', () => expect(formatCountdown(65)).toBe('1:05'));
});

describe('tree tray', () => {
  const mine = {
    starterCosmeticId: 2,
    ornaments: [
      { cosmeticId: 1, hungToday: false },
      { cosmeticId: 2, hungToday: false },
      { cosmeticId: 3, hungToday: true },
    ],
  };
  it('drops the starter first, then any ready one, then nothing', () => {
    expect(nextOrnament(mine)).toBe(2);
    expect(
      nextOrnament({ ...mine, ornaments: [{ cosmeticId: 2, hungToday: true }, mine.ornaments[0]] })
    ).toBe(1);
    expect(nextOrnament({ ...mine, ornaments: [{ cosmeticId: 2, hungToday: true }] })).toBeNull();
  });
  it('lists owned ornaments and marks the spent ones', () => {
    const tray = ornamentTray(mine);
    expect([...tray.ids]).toEqual([1, 2, 3]);
    expect([...tray.hungToday]).toEqual([3]);
  });
});

describe('canShowTreeImage', () => {
  it("draws only inside the domain ceiling and the viewer's own level", () => {
    expect(canShowTreeImage({ viewable: true, withinViewerLevel: true })).toBe(true);
    expect(canShowTreeImage({ viewable: true, withinViewerLevel: false })).toBe(false);
    // A url outside the domain ceiling is never drawn, whatever the viewer's own level says.
    expect(canShowTreeImage({ viewable: false, withinViewerLevel: true })).toBe(false);
  });
});
