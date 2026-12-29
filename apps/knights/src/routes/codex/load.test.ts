import { beforeEach, describe, expect, it, vi } from 'vitest';

const getPlayerStatusOrNew = vi.hoisted(() => vi.fn());
const startAtRow = vi.hoisted(() => ({ value: undefined as { startAt: Date } | undefined }));
vi.mock('$lib/server/db', () => ({
  db: {
    selectFrom: () => ({
      select: () => ({ where: () => ({ executeTakeFirst: async () => startAtRow.value }) }),
    }),
  },
}));
vi.mock('$lib/server/player-status', () => ({ getPlayerStatusOrNew }));
vi.mock('$lib/server/rank-badges', () => ({
  rankBadgeUrls: async () => ({ small: {}, large: { Knight: 'k450' } }),
}));

const dailyCap = vi.hoisted(() => ({ value: 20 }));
vi.mock('$lib/server/yesno/runtime', () => ({
  ratingReportSettings: async () => ({ dailyCap: dailyCap.value, threshold: 2 }),
}));

const { load } = await import('./+page.server');
const run = () => load({ locals: { user: { id: 7 } } } as never) as Promise<Record<string, any>>;

beforeEach(() => {
  getPlayerStatusOrNew.mockReset();
  getPlayerStatusOrNew.mockResolvedValue({ rank: 'Knight', level: 12 });
  startAtRow.value = { startAt: new Date('2026-03-14T00:00:00Z') };
});

describe('codex load', () => {
  it('quotes the daily report cap the game applies', async () => {
    dailyCap.value = 7;
    expect((await run()).reportsPerDay).toBe(7);
  });

  it("gives the ladder from config with each rank's gold multiplier and daily cap, and no vote weight", async () => {
    const page = await run();
    expect(page.ranks.map((r: { rank: string }) => r.rank)).toEqual([
      'Knight',
      'Templar',
      'Paladin',
    ]);
    expect(page.ranks[1]).not.toHaveProperty('voteWeight');
    expect(page.ranks[1]).toMatchObject({
      goldMultiplier: 1.25,
      dailyGoldCap: { from: 140_000, to: 180_000 },
      shieldCap: 2,
    });
    expect(page.ranks[0]).toHaveProperty('levels');
    expect(page.ranks[0]).toHaveProperty('accuracyBar');
  });

  it("carries the player's status and the large badge images", async () => {
    const page = await run();
    expect(page.status).toEqual({ rank: 'Knight', level: 12 });
    expect(page.badges).toEqual({ Knight: 'k450' });
  });

  it('quotes the rules facts, with the fervor formula read from config', async () => {
    const page = await run();
    expect(page.facts.hearts.max).toBe(3);
    expect(page.facts.fervor).toMatchObject({ scale: 100, windowDays: 7 });
    expect(page.fervorExample.sum).toBe('100 × 100 × 80% × 80% = 6,400');
  });
});
