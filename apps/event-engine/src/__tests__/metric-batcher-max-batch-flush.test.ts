// A flush that times out while events keep arriving: every add() over maxBatchSize used to join the
// in-flight flush and log its failure again, about 40 lines a second in production during a backlog.
import { expect, test, vi } from 'vitest';

vi.mock('@/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from '@/utils/logger';
import { metricBatcherMetrics } from '@/metrics';
import { MetricEventBatcher } from '@/services/metric-event-batcher';
import type { MetricEvent } from '@/types/events';

function event(i: number): MetricEvent {
  return {
    entityId: 1000 + i,
    entityType: 'Image',
    metricType: 'likeCount',
    metricValue: 1,
    userId: 77,
  };
}

const maxBatchLogs = () =>
  vi.mocked(logger.error).mock.calls.filter((c) => c[1] === 'Failed to flush at max batch size')
    .length;

async function failedBatches(): Promise<number> {
  return (await metricBatcherMetrics.batchesFailed.get()).values[0]?.value ?? 0;
}

test('a failed max-batch flush is logged and counted once, however many events arrive while it runs', async () => {
  let failInsert!: (err: Error) => void;
  const client = {
    insert: vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          failInsert = reject;
        })
    ),
  };
  const batcher = new MetricEventBatcher(client as never, 60_000, 3, 500_000, null);
  const failedBefore = await failedBatches();

  for (let i = 0; i < 3; i++) batcher.add(event(i)); // reaches maxBatchSize: the flush starts
  for (let i = 3; i < 43; i++) batcher.add(event(i)); // 40 more while it is in flight

  failInsert(new Error('Timeout exceeded'));
  await new Promise((r) => setTimeout(r, 0));

  expect(client.insert).toHaveBeenCalledTimes(1);
  expect(maxBatchLogs()).toBe(1);
  expect((await failedBatches()) - failedBefore).toBe(1);
  // Nothing is lost: the failed batch is back in the queue ahead of the 40 that arrived.
  expect(batcher.getStats().currentQueueSize).toBe(43);
});
