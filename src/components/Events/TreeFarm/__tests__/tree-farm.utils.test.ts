import { describe, expect, it } from 'vitest';
import {
  canShowTreeImage,
  defaultSpot,
  formatCountdown,
  formatEtaDuration,
  goalEta,
  goalProgress,
  groupByOrnamentTier,
  orderOrnaments,
  ornamentTierRank,
  rewardLabel,
  ornamentTray,
  secondsUntil,
} from '../tree-farm.utils';

const rung = (at: number | null, reached: boolean) => ({ at, reached, cosmetic: null });

describe('goalProgress', () => {
  it('fills from the last opened rung to the next target', () => {
    const milestones = [rung(50, true), rung(150, false)];
    expect(goalProgress(50, milestones)).toMatchObject({ fraction: 0, remaining: 100 });
    expect(goalProgress(100, milestones)).toMatchObject({ fraction: 0.5, remaining: 50 });
    expect(goalProgress(0, [rung(50, false)])).toMatchObject({ fraction: 0, remaining: 50 });
  });
  it('says coming soon, not every unlock reached, when the next target is not set', () => {
    expect(goalProgress(60, [rung(50, true), rung(null, false)])).toMatchObject({
      next: { at: null },
      fraction: 0,
      remaining: null,
    });
  });
  it('draws an empty bar for the empty goal shown while loading', () => {
    expect(goalProgress(0, [])).toMatchObject({ fraction: 0 });
  });
  it('has no next rung only when every rung is open', () => {
    expect(goalProgress(500, [rung(50, true), rung(150, true)])).toMatchObject({
      next: null,
      fraction: 1,
    });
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

describe('defaultSpot', () => {
  it('starts near the top and lands lower as the tree fills, never leaving the tree', () => {
    const first = defaultSpot(0);
    const later = defaultSpot(12);
    expect(later.y).toBeGreaterThan(first.y);
    for (let n = 0; n <= 25; n++) {
      const spot = defaultSpot(n);
      expect(spot.x).toBeGreaterThan(0.1);
      expect(spot.x).toBeLessThan(0.9);
      expect(spot.y).toBeLessThan(0.85);
    }
  });
  it('alternates sides so neighbours do not stack', () => {
    expect(defaultSpot(0).x).not.toBeCloseTo(defaultSpot(1).x, 2);
  });
});

describe('orderOrnaments', () => {
  it('puts hangable ornaments first and keeps each group in order', () => {
    const list = [
      { cosmeticId: 1, hungToday: true },
      { cosmeticId: 2, hungToday: false },
      { cosmeticId: 3, hungToday: true },
      { cosmeticId: 4, hungToday: false },
    ];
    expect(orderOrnaments(list).map((o) => o.cosmeticId)).toEqual([2, 4, 1, 3]);
  });
});

describe('groupByOrnamentTier', () => {
  const item = (id: number, unitAmount: number, tier?: unknown) => ({
    id,
    unitAmount,
    cosmetic: { data: { tier } },
  });

  it('lists tiers lowest first and each tier cheapest first', () => {
    const groups = groupByOrnamentTier([
      item(1, 3000, 'rare'),
      item(2, 500, 'common'),
      item(3, 1500, 'uncommon'),
      item(4, 500, 'common'),
      item(5, 3000, 'Legendary'),
    ]);
    expect(groups.map((g) => [g.tier, g.items.map((i) => i.id)])).toEqual([
      ['common', [2, 4]],
      ['uncommon', [3]],
      ['rare', [1]],
      ['legendary', [5]],
    ]);
  });

  it('puts an item with no tier or an unknown one last instead of dropping it', () => {
    const groups = groupByOrnamentTier([
      item(1, 500, 'mythic'),
      item(2, 500),
      item(3, 500, 'rare'),
    ]);
    expect(groups.map((g) => g.items.map((i) => i.id))).toEqual([[3], [2], [1]]);
  });
});

describe('ornamentTierRank', () => {
  it('dresses an owned ornament at the level its tier has on the shelf', () => {
    const shelf = groupByOrnamentTier(
      ['legendary', 'uncommon', 'rare'].map((tier, i) => ({
        id: i,
        unitAmount: 100,
        cosmetic: { data: { tier } },
      }))
    );
    for (const { tier, rank } of shelf) expect(ornamentTierRank(tier)).toBe(rank);
    expect(ornamentTierRank('Rare')).toBe(2);
  });

  it('leaves a starter with no tier plain', () => {
    expect(ornamentTierRank(null)).toBe(0);
  });
});

describe('rewardLabel', () => {
  it('moves "(Animated)" off the title and onto the kind line', () => {
    expect(rewardLabel('Tree Farm Twinkle Frame (Animated)', 'ProfileDecoration')).toEqual({
      title: 'Tree Farm Twinkle Frame',
      kind: 'Animated Avatar Frame',
    });
    expect(rewardLabel('Tree Farm Ornament Badge', 'Badge')).toEqual({
      title: 'Tree Farm Ornament Badge',
      kind: 'Badge',
    });
  });

  it('calls the nameplate rung animated though its name does not say so', () => {
    expect(rewardLabel('Tree Farm Evergreen Nameplate', 'NamePlate', 'nameplate').kind).toBe(
      'Animated Nameplate'
    );
    expect(rewardLabel('Tree Farm Ornament Badge', 'Badge', 'badge').kind).toBe('Badge');
  });

  it('keeps only "Animated" as the kind when the type is unknown, and nothing otherwise', () => {
    expect(rewardLabel('Tree Farm Snowy Farm (Animated)', null)).toEqual({
      title: 'Tree Farm Snowy Farm',
      kind: 'Animated',
    });
    expect(rewardLabel('Tree Farm Ornament Garland', null)).toEqual({
      title: 'Tree Farm Ornament Garland',
      kind: null,
    });
  });
});

describe('goalEta', () => {
  const asOf = new Date('2026-12-09T19:00:00Z');

  it('projects the remaining trees at the trailing pace from when it was counted', () => {
    // 30 trees in 3 h is 10 an hour, so 25 to go is 2.5 h after asOf.
    const eta = goalEta(25, { trees: 30, hours: 3, asOf });
    expect(eta?.hours).toBe(2.5);
    expect(eta?.at.toISOString()).toBe('2026-12-09T21:30:00.000Z');
  });

  it('has no ETA with no target, nothing left, no pace or no ships in the window', () => {
    const pace = { trees: 30, hours: 3, asOf };
    expect(goalEta(null, pace)).toBeNull();
    expect(goalEta(0, pace)).toBeNull();
    expect(goalEta(25, null)).toBeNull();
    expect(goalEta(25, undefined)).toBeNull();
    expect(goalEta(25, { ...pace, trees: 0 })).toBeNull();
  });

  it('has no ETA at or after the end, when trees stop shipping', () => {
    const pace = { trees: 30, hours: 3, asOf };
    // 2.5 h after asOf is 21:30.
    expect(goalEta(25, pace, new Date('2026-12-09T21:30:00Z'))).toBeNull();
    expect(goalEta(25, pace, new Date('2026-12-09T21:31:00Z'))?.hours).toBe(2.5);
  });
});

describe('formatEtaDuration', () => {
  it.each([
    [0.4, 'Under an hour'],
    [1.2, 'About 1 hour'],
    [9.6, 'About 10 hours'],
    [47, 'About 47 hours'],
    [80, 'About 3 days'],
  ])('%s h reads "%s"', (hours, text) => {
    expect(formatEtaDuration(hours)).toBe(text);
  });
});
