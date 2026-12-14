import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

// `image-metrics-anon-guard` ON with `image-metrics-ssr-guard` OFF: the anon guard does nothing,
// because the browser's fill-in (`image.getStats`) it relies on reads nothing while the SSR guard is
// off. A signed-out client read of one image reads ClickHouse as before. A file of its own because
// the flag gates read Flipt at most once per 5s per process.
// Harness: image-metrics-ssr-guard.test.ts (only process boundaries are mocked).

vi.hoisted(() => {
  process.env.EVENT_ENGINE_LOG_LEVEL = 'ERROR';
});

const { query, isFliptSyncMock } = vi.hoisted(() => ({
  // Answers `Like: 11` for every id a populate names.
  query: vi.fn(async ({ query }: { query: string }) => {
    const ids = (/entityId IN \(([^)]*)\)/.exec(query)?.[1] ?? '').split(',').map(Number);
    return { json: async () => ids.map((id) => ({ entityId: id, metricType: 'Like', value: 11 })) };
  }),
  isFliptSyncMock: vi.fn(),
}));

vi.mock('~/server/clickhouse/client', () => ({ clickhouse: { query } }));
vi.mock('~/server/clickhouse/metrics-client', () => ({ clickhouseMetrics: undefined }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFliptSync: isFliptSyncMock,
  getFliptClientSync: () => ({}),
}));

import { getImageMetricsObject } from '../image.service';
import { redisMock } from '~/__tests__/mocks/redis.mock';

const FLAGS: Record<string, boolean> = {
  'image-metrics-ssr-guard': false,
  'image-metrics-swr': true,
  'image-metrics-anon-guard': true,
};

describe('image-metrics-anon-guard needs image-metrics-ssr-guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.__civitaiImageMetricsGuard = undefined;
    isFliptSyncMock.mockImplementation((key: string) => FLAGS[key] ?? null);
    redisMock.redis.hGetAll.mockResolvedValue({});
    redisMock.redis.get.mockResolvedValue(null);
    redisMock.redis.eval.mockResolvedValue(1);
  });

  it('a signed-out client read of a cold id reads ClickHouse', async () => {
    const value = await getImageMetricsObject([{ id: 600 }], {
      guard: { mode: 'fill', anonymous: true, pageClientRead: true },
    });

    expect(value[600]?.reactionLike).toBe(11);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
