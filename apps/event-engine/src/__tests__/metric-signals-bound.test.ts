// Outside `src/common` for the reason given at the top of signals.test.ts.
import { afterEach, expect, test, vi } from 'vitest';
import { config } from '@/config';
import { EventProcessor } from '@/services/event-processor';
import { metricSignals } from '@/services/metric-signals';
import { signalsMetrics } from '@/metrics';
import type { CacheUpdate, MetricEvent } from '@/types/events';

let restore: (() => void) | null = null;
// Hung sends hold slots on the singleton: release them so the next test starts with all of them free.
let hung: (() => void)[] = [];
afterEach(async () => {
  for (const release of hung) release();
  hung = [];
  await new Promise((r) => setTimeout(r, 0));
  restore?.();
  restore = null;
});

/** addMetricEvent from a real EventProcessor, with sendDelta replaced by sends that hang until released. */
function consumePath() {
  const pending: (() => void)[] = [];
  hung = pending;
  const original = metricSignals.sendDelta;
  metricSignals.sendDelta = (() =>
    new Promise<void>((resolve) => {
      pending.push(resolve);
    })) as typeof metricSignals.sendDelta;
  restore = () => {
    metricSignals.sendDelta = original;
  };

  const proc = Object.create(EventProcessor.prototype) as EventProcessor;
  Object.assign(proc, {
    excludedUsers: { has: () => false },
    redisCache: { increment: async () => undefined, incrementOnce: async () => undefined },
    metricBatcher: { add: () => undefined },
  });
  const actions = (
    proc as unknown as {
      createActions(meta: unknown, ts: Date): { addMetricEvent(e: MetricEvent): void };
    }
  ).createActions({ topic: 't', partition: 0, offset: '0' }, new Date());

  const add = (n: number) => {
    for (let i = 0; i < n; i++) {
      actions.addMetricEvent({
        entityType: 'Image',
        entityId: i + 1,
        userId: 7,
        metricType: 'likeCount',
        metricValue: 1,
      } as MetricEvent);
    }
  };
  return { pending, add };
}

async function skippedCount(): Promise<number> {
  return (await signalsMetrics.signalsSkipped.get()).values[0]?.value ?? 0;
}

// A backlog catch-up calls addMetricEvent far faster than the signals endpoint answers. Unbounded,
// every event left a 10 s request open and the pile starved the event loop (liveness restarts).
test('the consume path holds at most SIGNALS_MAX_IN_FLIGHT signal sends open and skips the rest', async () => {
  const limit = config.signals.maxInFlight;
  const { pending, add } = consumePath();
  const skippedBefore = await skippedCount();

  add(limit + 50);

  expect(pending).toHaveLength(limit);
  expect((await skippedCount()) - skippedBefore).toBe(50);
});

test('a finished send frees its slot', async () => {
  const limit = config.signals.maxInFlight;
  const { pending, add } = consumePath();

  add(limit + 1);
  expect(pending).toHaveLength(limit);

  pending[0]();
  await new Promise((r) => setTimeout(r, 0));
  add(1);

  expect(pending).toHaveLength(limit + 1);
});

test('a send that rejects frees its slot too', async () => {
  const limit = config.signals.maxInFlight;
  const original = metricSignals.sendDelta;
  let calls = 0;
  metricSignals.sendDelta = (async (_u: CacheUpdate) => {
    calls++;
    throw new Error('endpoint down');
  }) as typeof metricSignals.sendDelta;
  restore = () => {
    metricSignals.sendDelta = original;
  };

  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < limit; i++) {
      metricSignals.sendDeltaDetached({
        entityType: 'Image',
        entityId: i,
        metricType: 'likeCount',
        metricValue: 1,
      } as CacheUpdate);
    }
    await new Promise((r) => setTimeout(r, 0));
  }

  expect(calls).toBe(limit * 3);
});

test('a signals timeout is counted as one, so a timeout flood shows in Prometheus', async () => {
  const { MetricSignals } = await import('@/services/metric-signals');
  const signals = new MetricSignals();
  Object.assign(signals, {
    signalsService: {
      isEnabled: () => true,
      sendSignal: async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    },
  });
  const count = async () => (await signalsMetrics.signalsTimedOut.get()).values[0]?.value ?? 0;
  const before = await count();

  await signals.sendDelta({
    entityType: 'Image',
    entityId: 1,
    metricType: 'likeCount',
    metricValue: 1,
  } as CacheUpdate);

  expect((await count()) - before).toBe(1);
});

test('a flood of failures logs one line per window, carrying the count', async () => {
  const { MetricSignals } = await import('@/services/metric-signals');
  const { logger } = await import('@/utils/logger');
  const signals = new MetricSignals();
  Object.assign(signals, {
    signalsService: {
      isEnabled: () => true,
      sendSignal: async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    },
  });
  const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  try {
    const update = {
      entityType: 'Image',
      entityId: 1,
      metricType: 'likeCount',
      metricValue: 1,
    } as CacheUpdate;
    for (let i = 0; i < 500; i++) await signals.sendDelta(update);

    expect(errorSpy).toHaveBeenCalledTimes(1);
  } finally {
    errorSpy.mockRestore();
  }
});

test.each([Number.NaN, 0, -5])(
  'a max-in-flight of %s falls back to the default cap',
  async (bad) => {
    const { MetricSignals } = await import('@/services/metric-signals');
    const signals = new MetricSignals(bad);
    const pending: (() => void)[] = [];
    hung = pending;
    signals.sendDelta = (() =>
      new Promise<void>((resolve) => {
        pending.push(resolve);
      })) as typeof signals.sendDelta;

    for (let i = 0; i < 200; i++) {
      signals.sendDeltaDetached({
        entityType: 'Image',
        entityId: i,
        metricType: 'likeCount',
        metricValue: 1,
      } as CacheUpdate);
    }

    expect(pending).toHaveLength(128);
  }
);
