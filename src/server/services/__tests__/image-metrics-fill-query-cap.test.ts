import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

// `image-metrics-fill-query-cap` ON: a guarded `fill` image-metrics read sends
// max_concurrent_queries_for_user=24 with every query it makes to the DEDICATED metrics ClickHouse,
// merged over MetricService's own settings. Server renders, unguarded reads and the shared client
// send nothing. Runs the REAL MetricService against two fake ClickHouse clients; only process
// boundaries are mocked. The flag-off case is image-metrics-fill-query-cap-off.test.ts (the flag
// gates read Flipt at most once per 5s per process).

vi.hoisted(() => {
  process.env.EVENT_ENGINE_LOG_LEVEL = 'ERROR';
});

const { shared, dedicated, flags, isFliptSyncMock } = vi.hoisted(() => {
  const fakeClickhouse = () => {
    const query = vi.fn(async ({ query }: { query: string }) => {
      const ids = (/entityId IN \(([^)]*)\)/.exec(query)?.[1] ?? '').split(',').map(Number);
      return {
        json: async () => ids.map((id) => ({ entityId: id, metricType: 'Like', value: 7 })),
      };
    });
    return { client: { query }, query };
  };
  return {
    shared: fakeClickhouse(),
    dedicated: fakeClickhouse(),
    flags: {
      'image-metrics-ssr-guard': true,
      'image-metrics-swr': true,
      'image-metrics-fill-query-cap': true,
      'image-metrics-dedicated-clickhouse': true,
    } as Record<string, boolean>,
    isFliptSyncMock: vi.fn(),
  };
});

vi.mock('~/server/clickhouse/client', () => ({ clickhouse: shared.client }));
vi.mock('~/server/clickhouse/metrics-client', () => ({ clickhouseMetrics: dedicated.client }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFliptSync: isFliptSyncMock,
  getFliptClientSync: () => ({}),
}));

import { getImageMetricsObject } from '../image.service';
import { resetImageMetricsClickhouseGateForTests } from '../image-metrics-clickhouse';
import { redisMock } from '~/__tests__/mocks/redis.mock';

type QueryParams = { clickhouse_settings?: Record<string, unknown>; abort_signal?: AbortSignal };
const settingsOf = (query: typeof dedicated.query) =>
  (query.mock.calls as unknown as [QueryParams][]).map(([p]) => p.clickhouse_settings ?? {});

describe('image-metrics-fill-query-cap on', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.__civitaiImageMetricsGuard = undefined;
    flags['image-metrics-dedicated-clickhouse'] = true;
    resetImageMetricsClickhouseGateForTests();
    isFliptSyncMock.mockImplementation((key: string) => flags[key] ?? null);
    // Every id is a cold miss whose populate lock is won, so each read queries ClickHouse.
    redisMock.redis.hGetAll.mockResolvedValue({});
    redisMock.redis.get.mockResolvedValue(null);
    redisMock.redis.eval.mockResolvedValue(1);
  });

  it("a fill read sends the per-query cap of 24 to the dedicated ClickHouse, over MetricService's own settings", async () => {
    const value = await getImageMetricsObject([{ id: 700 }], {
      guard: { mode: 'fill', anonymous: true },
    });

    expect(value[700]?.reactionLike).toBe(7);
    expect(dedicated.query).toHaveBeenCalled();
    for (const settings of settingsOf(dedicated.query)) {
      expect(settings.max_concurrent_queries_for_user).toBe(24);
      expect(settings.max_threads).toBe(1);
    }
    for (const [params] of dedicated.query.mock.calls as unknown as [QueryParams][])
      expect(params.abort_signal).toBeInstanceOf(AbortSignal);
  });

  it('a server render sends no per-query cap', async () => {
    await getImageMetricsObject([{ id: 701 }], { guard: { mode: 'ssr', anonymous: true } });

    expect(dedicated.query).toHaveBeenCalled();
    for (const settings of settingsOf(dedicated.query))
      expect(settings).not.toHaveProperty('max_concurrent_queries_for_user');
  });

  it('an unguarded read sends no per-query cap', async () => {
    await getImageMetricsObject([{ id: 702 }]);

    expect(dedicated.query).toHaveBeenCalled();
    for (const settings of settingsOf(dedicated.query))
      expect(settings).not.toHaveProperty('max_concurrent_queries_for_user');
  });

  it('a fill read on the shared ClickHouse sends no per-query cap (its login may refuse the SET)', async () => {
    flags['image-metrics-dedicated-clickhouse'] = false;
    resetImageMetricsClickhouseGateForTests();

    await getImageMetricsObject([{ id: 703 }], { guard: { mode: 'fill', anonymous: true } });

    expect(dedicated.query).not.toHaveBeenCalled();
    expect(shared.query).toHaveBeenCalled();
    for (const settings of settingsOf(shared.query))
      expect(settings).not.toHaveProperty('max_concurrent_queries_for_user');
  });
});
