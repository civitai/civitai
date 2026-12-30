import { afterEach, describe, expect, it, vi } from 'vitest';

// The engagement page's load: the Hot rank read must never hold up or take down the list.
const holder = vi.hoisted(() => ({
  hotRanks: (() => Promise.resolve(null)) as () => Promise<unknown>,
  notified: (() => Promise.resolve({ 10: 7 })) as () => Promise<unknown>,
  logged: vi.fn(),
}));

vi.mock('$lib/server/engagement', () => ({
  getModelEngagement: async () => [{ modelId: 10 }],
  getHotRanks: () => holder.hotRanks(),
  hotRankAsOf: (day: string | null) => (day ? 'as of last night' : null),
}));
vi.mock('$lib/server/notified', () => ({ getNotifiedCounts: () => holder.notified() }));
vi.mock('$lib/server/logger', () => ({ getLogger: () => ({ logToAxiom: holder.logged }) }));
vi.mock('$lib/server/table-sort', () => ({ readTableSort: () => null }));

const { load } = await import('../../../routes/(app)/analytics/engagement/+page.server');
const run = () =>
  load({ locals: { user: { id: 1 } }, cookies: {} } as unknown as Parameters<
    typeof load
  >[0]) as Promise<Record<string, unknown>>;

afterEach(() => {
  vi.useRealTimers();
});

describe('engagement page load', () => {
  it('serves the list with no ranks when the rank read fails', async () => {
    holder.hotRanks = () => Promise.reject(new Error('clickhouse down'));

    expect(await run()).toMatchObject({ engagement: [{ modelId: 10 }], hotRanks: null });
  });

  it('stops waiting for a stalled rank read after 3 seconds', async () => {
    vi.useFakeTimers();
    holder.hotRanks = () => new Promise(() => undefined);

    const result = run();
    await vi.advanceTimersByTimeAsync(3_000);

    expect(await result).toMatchObject({ engagement: [{ modelId: 10 }], hotRanks: null });
  });

  it('serves everything else when the notified read fails or stalls', async () => {
    vi.useFakeTimers();
    holder.hotRanks = () => Promise.resolve({ day: null });
    holder.notified = () => Promise.reject(new Error('replica down'));
    expect(await run()).toMatchObject({ engagement: [{ modelId: 10 }], notified: null });
    expect(holder.logged).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'engagement-notified-unavailable' })
    );

    holder.notified = () => new Promise(() => undefined);
    const result = run();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await result).toMatchObject({ engagement: [{ modelId: 10 }], notified: null });
    expect(holder.logged).toHaveBeenLastCalledWith({ name: 'engagement-notified-timeout' });
  });
});
