import { describe, expect, it } from 'vitest';
import {
  buildReadout,
  formatReadout,
  METRICS,
  toExposedUsers,
  toMembershipUsers,
  MEMBERSHIP_WINDOW_MS,
  type ExposedUser,
  type ExposureRow,
  type MetricKey,
  toWeek1Users,
} from '../readout';

const zero = Object.fromEntries(Object.keys(METRICS).map((k) => [k, 0])) as Record<
  MetricKey,
  number
>;
let nextId = 1;
function users(variant: string, n: number, successes: Partial<Record<MetricKey, number>> = {}) {
  return Array.from({ length: n }, (_, i): ExposedUser => {
    const outcomes = { ...zero };
    for (const [k, count] of Object.entries(successes)) {
      if (i < (count ?? 0)) outcomes[k as MetricKey] = 1;
    }
    return { userId: nextId++, variant, nVariants: 1, outcomes };
  });
}
const BEFORE_READ = new Date('2026-11-10T00:00:00Z');
const AFTER_READ = new Date('2026-11-25T00:00:00Z');

describe('buildReadout', () => {
  it('reports the primary metric per arm and the treatment effect against control', () => {
    const r = buildReadout(
      'hatTurfFeedCard',
      [
        ...users('control', 1000, { placedFromFeed: 100 }),
        ...users('badge-popover', 1000, { placedFromFeed: 150 }),
      ],
      AFTER_READ
    );
    expect(r.arms.map((a) => [a.variant, a.users])).toEqual([
      ['control', 1000],
      ['badge-popover', 1000],
    ]);
    const primary = r.comparisons.find((c) => c.role === 'primary')!;
    expect(primary.metric).toBe('placedFromFeed');
    expect(primary.result!.diff).toBeCloseTo(0.05, 10);
    expect(primary.result!.p).toBeLessThan(0.01);
    expect(primary.alpha).toBe(0.05);
    expect(r.srm.mismatch).toBe(false);
    expect(r.interim).toBe(false);
  });

  it('splits α across secondary metrics', () => {
    const r = buildReadout('hatTurfFeedCard', [
      ...users('control', 10),
      ...users('badge-popover', 10),
    ]);
    const secondary = r.comparisons.filter((c) => c.role === 'secondary');
    expect(secondary).toHaveLength(4);
    for (const c of secondary) expect(c.alpha).toBeCloseTo(0.05 / 4, 10);
  });

  it('POSITIVE CONTROL: flags a sample-ratio mismatch and says not to read', () => {
    const r = buildReadout(
      'hatTurfFeedCard',
      [...users('control', 5000), ...users('badge-popover', 5400)],
      AFTER_READ
    );
    expect(r.srm.mismatch).toBe(true);
    expect(formatReadout(r)).toContain('SRM: do not read results');
  });

  it('excludes users seen in more than one arm and counts them', () => {
    const mixed = users('control', 3).map((u) => ({ ...u, nVariants: 2 }));
    const r = buildReadout('hatTurfFeedCard', [
      ...mixed,
      ...users('control', 10),
      ...users('badge-popover', 10),
    ]);
    expect(r.contaminatedUsers).toBe(3);
    expect(r.arms.find((a) => a.variant === 'control')!.users).toBe(10);
  });

  it('marks a read before the pre-registered date as interim', () => {
    const r = buildReadout('hatTurfFeedCard', users('control', 2), BEFORE_READ);
    expect(r.interim).toBe(true);
    expect(formatReadout(r)).toContain('INTERIM');
  });
});

describe('toExposedUsers', () => {
  const firstSeen = Date.UTC(2026, 10, 10, 23, 0, 0) / 1000;
  const row: ExposureRow = {
    userId: 9,
    variant: 'badge-popover',
    firstSeen,
    nVariants: 1,
    joined: 1,
    inviteDismissed: 0,
    feedSaved: 0,
    hatCountOpened: 0,
    hidAllHats: 0,
  };
  const at = (secondsFromFirstSeen: number, source: string | null = null) => ({
    atMs: (firstSeen + secondsFromFirstSeen) * 1000,
    source,
  });

  it('counts placements from just before exposure (tracker lag) but not earlier ones', () => {
    const [u] = toExposedUsers([row], new Map([[9, [at(-3600), at(-30), at(10)]]]));
    expect(u.outcomes.placements).toBe(2);
  });

  it('counts feed placements by their source, and return days by UTC date', () => {
    const [u] = toExposedUsers([row], new Map([[9, [at(10, 'feed'), at(3700, 'image-detail')]]]));
    expect(u.outcomes.placedFromFeed).toBe(1);
    // 23:00:10 and 00:01:40 the next day, in UTC.
    expect(u.outcomes.returned2Days).toBe(1);
  });

  it('gives an exposed user with no placements zeroes, not a missing row', () => {
    const [u] = toExposedUsers([row], new Map());
    expect(u.outcomes).toMatchObject({ placements: 0, placedAny: 0, joined: 1 });
  });
});

describe('an arm with no users', () => {
  it('reports the empty arm instead of a verdict', () => {
    const r = buildReadout('hatTurfFeedCard', users('control', 50));
    expect(r.comparisons.every((c) => c.result === null)).toBe(true);
    expect(formatReadout(r)).toContain('an arm has no users');
  });
});

describe('trainingCheckoutMembershipOffer', () => {
  const seen = 1_793_000_000;
  const at = (ms: number) => seen * 1000 + ms;
  const exposed = (userId: number) => ({ userId, variant: 'offer', firstSeen: seen, nVariants: 1 });

  it('counts a membership bought within 30 days of first exposure, and only that', () => {
    const starts = new Map([
      [1, [{ atMs: at(60 * 60 * 1000), buzzType: 'yellow', gift: false }]],
      [2, [{ atMs: at(MEMBERSHIP_WINDOW_MS + 1), buzzType: 'yellow', gift: false }]],
      [3, [{ atMs: at(-2 * 24 * 60 * 60 * 1000), buzzType: 'yellow', gift: false }]],
    ]);
    const got = toMembershipUsers([exposed(1), exposed(2), exposed(3), exposed(4)], starts);
    expect(got.map((u) => u.outcomes.membership30d)).toEqual([1, 0, 0, 0]);
  });

  it('leaves out gift and referral memberships, which the offer cannot cause', () => {
    const starts = new Map([
      [1, [{ atMs: at(1000), buzzType: 'yellow', gift: true }]],
      [2, [{ atMs: at(1000), buzzType: 'referral', gift: false }]],
    ]);
    const got = toMembershipUsers([exposed(1), exposed(2)], starts);
    expect(got.map((u) => u.outcomes.membership30d)).toEqual([0, 0]);
  });

  it('reads its primary metric per arm', () => {
    const r = buildReadout(
      'trainingCheckoutMembershipOffer',
      [
        ...users('control', 500, { membership30d: 10 }),
        ...users('offer', 500, { membership30d: 40 }),
      ],
      AFTER_READ
    );
    const primary = r.comparisons.find((c) => c.role === 'primary');
    expect(primary?.metric).toBe('membership30d');
    expect(primary?.result?.p).toBeLessThan(0.05);
    expect(r.arms.map((a) => Object.keys(a.metrics))).toEqual([
      ['membership30d'],
      ['membership30d'],
    ]);
  });
});

describe('toWeek1Users', () => {
  const DAY = 86_400;
  const grantAt = 1_800_000_000;
  const at = (day: number) => new Date((grantAt + day * DAY) * 1000);
  const member = (userId: number, variant: string, over = {}) => ({
    userId,
    variant,
    grantAt,
    activeDays: 0b101,
    messaged: variant === 'nudge',
    canceled7d: false,
    ...over,
  });
  const reads = {
    bonuses: new Map([
      [1, [grantAt, grantAt + 30 * DAY]],
      [2, [grantAt, grantAt + 60 * DAY]],
    ]),
    spent: new Map([[1, 250]]),
    generation: new Map([[1, { total: 200, provider: 50 }]]),
    unsubscribed: new Set([2]),
  };

  it('reads every metric per member; a grant outside days 25-40 is not a renewal', () => {
    const users = toWeek1Users(
      [member(1, 'nudge'), member(2, 'control', { activeDays: 0, canceled7d: true })],
      reads,
      at(70)
    );
    expect(users.map((u) => u.outcomes)).toEqual([
      {
        renewed: 1,
        buzzSpent0to6: 250,
        activeDays0to6: 2,
        messaged: 1,
        canceled7d: 0,
        emailUnsub: 0,
        generationBuzz0to6: 200,
        providerBuzz0to6: 50,
      },
      {
        renewed: 0,
        buzzSpent0to6: 0,
        activeDays0to6: 0,
        messaged: 0,
        canceled7d: 1,
        emailUnsub: 1,
        generationBuzz0to6: 0,
        providerBuzz0to6: 0,
      },
    ]);
  });

  it('leaves out a member still in their first week', () => {
    const members = [member(1, 'nudge'), member(2, 'control', { grantAt: grantAt + 5 * DAY })];
    expect(toWeek1Users(members, reads, at(8)).map((u) => u.userId)).toEqual([1]);
  });

  it('pools the provider share over the arm and averages provider Buzz over every member', () => {
    const generation = new Map([
      [1, { total: 1000, provider: 100 }],
      [2, { total: 200, provider: 200 }],
    ]);
    const enrolled = [
      member(1, 'nudge'),
      member(2, 'nudge'),
      member(3, 'nudge'),
      member(4, 'control'),
    ];
    const r = buildReadout(
      'membershipWeek1Nudge',
      toWeek1Users(enrolled, { ...reads, generation }, at(70))
    );
    const [control, nudge] = r.arms;
    expect(nudge.metrics.providerSpendShare).toMatchObject({ ratio: 0.25 });
    expect(nudge.metrics.providerBuzz0to6).toMatchObject({ n: 3, mean: 100 });
    expect(control.metrics.providerSpendShare).toMatchObject({ ratio: null });
    const text = formatReadout(r);
    expect(text).toContain('25.00% (300/1200)');
    expect(text).toContain('n/a (0/0)');
    expect(r.comparisons.map((c) => c.metric)).not.toContain('providerBuzz0to6');
  });
});
