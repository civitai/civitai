import { afterEach, describe, expect, it, vi } from 'vitest';

const holder = vi.hoisted(() => ({
  execute: vi.fn(async (): Promise<{ rows: unknown[] }> => ({
    rows: [{ modelId: 10, notified: '7' }],
  })),
  asked: vi.fn(),
  logged: vi.fn(),
}));

vi.mock('$lib/server/db', () => ({ dbRead: {} }));
vi.mock('$lib/server/cache', () => ({
  createCache: ({ fetch }: { fetch: (args: unknown) => Promise<unknown> }) => ({ get: fetch }),
}));
vi.mock('$lib/server/logger', () => ({ getLogger: () => ({ logToAxiom: holder.logged }) }));
vi.mock('$lib/server/notified-sql', () => ({
  notifiedCountsSql: (...args: unknown[]) => {
    holder.asked(...args);
    return { execute: holder.execute };
  },
}));

const { notifiedHandler } = await import('../notified');
const get = async (ids: string) =>
  notifiedHandler({
    locals: { user: { id: 1 } },
    url: new URL(`http://cs.test/analytics/engagement/notified?ids=${ids}`),
  } as unknown as Parameters<typeof notifiedHandler>[0]);

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('GET /analytics/engagement/notified', () => {
  it('counts for the signed-in creator, asking for each model once', async () => {
    const res = await get('30,10,30');
    expect(await res.json()).toEqual({ 10: 7 });
    expect(holder.asked).toHaveBeenCalledWith(1, [10, 30]);
  });

  it('refuses bad ids and more than a page of them, without a query', async () => {
    const tooMany = Array.from({ length: 101 }, (_, i) => i + 1).join(',');
    for (const ids of ['', '10,x', '-1', tooMany])
      await expect(get(ids)).rejects.toMatchObject({ status: 400 });
    expect(holder.asked).not.toHaveBeenCalled();
  });

  it('answers 503 when the read fails or stalls', async () => {
    holder.execute.mockRejectedValueOnce(new Error('replica down'));
    await expect(get('10')).rejects.toMatchObject({ status: 503 });
    expect(holder.logged).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'engagement-notified-unavailable' })
    );

    vi.useFakeTimers();
    holder.execute.mockReturnValueOnce(new Promise(() => undefined));
    const stalled = expect(get('10')).rejects.toMatchObject({ status: 503 });
    await vi.advanceTimersByTimeAsync(5_000);
    await stalled;
    expect(holder.logged).toHaveBeenLastCalledWith({ name: 'engagement-notified-timeout' });
  });
});
