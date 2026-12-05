import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

// `image-metrics-fill-query-cap` OFF: a guarded `fill` image-metrics read sends no per-query cap,
// as before. A file of its own because the flag gates read Flipt at most once per 5s per process.
// Harness: image-metrics-fill-query-cap.test.ts.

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
      'image-metrics-fill-query-cap': false,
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

describe('image-metrics-fill-query-cap off', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.__civitaiImageMetricsGuard = undefined;
    resetImageMetricsClickhouseGateForTests();
    isFliptSyncMock.mockImplementation((key: string) => flags[key] ?? null);
    redisMock.redis.hGetAll.mockResolvedValue({});
    redisMock.redis.get.mockResolvedValue(null);
    redisMock.redis.eval.mockResolvedValue(1);
  });

  it('a fill read sends no per-query cap', async () => {
    const value = await getImageMetricsObject([{ id: 800 }], {
      guard: { mode: 'fill', anonymous: true },
    });

    expect(value[800]?.reactionLike).toBe(7);
    expect(dedicated.query).toHaveBeenCalled();
    for (const settings of settingsOf(dedicated.query))
      expect(settings).not.toHaveProperty('max_concurrent_queries_for_user');
  });
});
