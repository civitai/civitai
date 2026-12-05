// One row ClickHouse cannot parse must not wedge the metric pipeline: a failed batch is re-queued
// whole (#11379), so a bad row that fails every retry would block the Kafka offset forever. The bad
// row is dropped and counted, the rest lands, and the offset commits. A failure that is not about
// the rows (connection, timeout, server) still re-queues everything that did not land.
import { describe, expect, test, vi } from 'vitest';

vi.mock('@/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { ClickHouseError } from '@clickhouse/client';
import { jobsHandler } from '@/handlers/jobs';
import { jobsHandlerMetrics, metricBatcherMetrics } from '@/metrics';
import { MetricEventBatcher } from '@/services/metric-event-batcher';
import type { MetricEventRow } from '@/services/secondary-metric-tee';
import type { MetricEvent } from '@/types/events';

const POISON_ID = '5-20260909150629757';

const parseError = () =>
  new ClickHouseError({
    message: "Cannot parse input: expected ',' before: '-20260909150629757'",
    code: '27',
    type: 'CANNOT_PARSE_INPUT_ASSERTION_FAILED',
  });

/**
 * A fake ClickHouse that refuses a whole insert the way the server does: one unparseable row
 * fails every row in it. `refuses` says which rows it cannot parse; `outage` fails an insert for
 * a reason that is not the rows.
 */
function fakeClickhouse(opts: {
  refuses?: (row: MetricEventRow) => boolean;
  outage?: (call: number, rows: MetricEventRow[]) => Error | undefined;
}) {
  const landed: MetricEventRow[] = [];
  let calls = 0;
  const client = {
    insert: vi.fn(async ({ values }: { values: MetricEventRow[] }) => {
      calls += 1;
      const down = opts.outage?.(calls, values);
      if (down) throw down;
      const refuses = opts.refuses ?? ((r) => typeof r.entityId !== 'number' && r.entityId != null);
      if (values.some(refuses)) throw parseError();
      landed.push(...values);
    }),
  };
  return { client, landed };
}

function events(n: number, offset = 0): MetricEvent[] {
  return Array.from({ length: n }, (_, i) => ({
    entityId: 1000 + offset + i,
    entityType: 'Image',
    metricType: 'remixCount',
    metricValue: 1,
    userId: 77,
    timestamp: new Date(Date.UTC(2026, 11, 3, 15, 24, i % 60)),
  }));
}

function batcherOn(client: unknown, maxRejectedRowsPerFlush?: number) {
  // A long interval and a batch size above every test's volume, so only flush() calls flush.
  const batcher = new MetricEventBatcher(
    client as never,
    60_000,
    1_000_000,
    500_000,
    null,
    maxRejectedRowsPerFlush
  );
  const commits: Map<string, string>[] = [];
  batcher.onFlushed((s) => void commits.push(s));
  return { batcher, commits };
}

async function rejectedCount() {
  const { values } = await metricBatcherMetrics.eventsRejected.get();
  return values.reduce((sum, v) => sum + v.value, 0);
}

const ids = (rows: MetricEventRow[]) =>
  rows.map((r) => r.entityId).sort((a, b) => Number(a) - Number(b));

describe('a batch with one row ClickHouse cannot parse', () => {
  test('a non-numeric entityId is dropped before the insert; the rest lands and the offset commits', async () => {
    const ch = fakeClickhouse({});
    const { batcher, commits } = batcherOn(ch.client);
    const good = events(49);
    const before = await rejectedCount();

    good.slice(0, 20).forEach((e) => batcher.add(e));
    batcher.add({ ...good[0], entityId: POISON_ID as unknown as number });
    good.slice(20).forEach((e) => batcher.add(e));
    batcher.markOffset({ topic: 'clickhouse.jobs', partition: 3, offset: '900' });

    await batcher.flush();

    expect(ids(ch.landed)).toEqual(good.map((e) => e.entityId));
    expect(commits).toEqual([new Map([['clickhouse.jobs:3', '900']])]);
    expect(batcher.getStats()).toEqual({ currentQueueSize: 0, partitionsTracked: 0 });
    expect((await rejectedCount()) - before).toBe(1);
    // The row never reached ClickHouse: one insert of the 49 good rows. Isolating it after a
    // refusal would take a refused insert of all 50 and then several more.
    expect(ch.client.insert).toHaveBeenCalledTimes(1);
    expect(ch.client.insert.mock.calls[0][0].values).toHaveLength(49);
  });

  test('a digits-only string entityId is coerced and lands as a number', async () => {
    const ch = fakeClickhouse({});
    const { batcher, commits } = batcherOn(ch.client);
    batcher.add({ ...events(1)[0], entityId: '123' as unknown as number });
    batcher.markOffset({ topic: 't', partition: 0, offset: '1' });

    await batcher.flush();

    expect(ch.landed.map((r) => r.entityId)).toEqual([123]);
    expect(commits).toHaveLength(1);
  });

  test('a row that passes validation but ClickHouse refuses is isolated and dropped; the rest lands', async () => {
    // Stands in for any row the server cannot parse that the pre-insert check does not know about.
    const ch = fakeClickhouse({ refuses: (r) => r.entityId === 1037 });
    const { batcher, commits } = batcherOn(ch.client);
    const all = events(100);
    all.forEach((e) => batcher.add(e));
    batcher.markOffset({ topic: 't', partition: 1, offset: '5000' });
    const before = await rejectedCount();

    await batcher.flush();

    expect(ids(ch.landed)).toEqual(all.map((e) => e.entityId).filter((id) => id !== 1037));
    expect(commits).toEqual([new Map([['t:1', '5000']])]);
    expect(batcher.getStats().currentQueueSize).toBe(0);
    expect((await rejectedCount()) - before).toBe(1);
  });

  test('more refused rows than the per-flush cap: nothing is dropped, every row re-queued with its offsets', async () => {
    // A table that refuses every row (a changed column, a server setting) must back up like an
    // outage, not lose up to the cap on every flush and then commit past them once it recovers.
    const ch = fakeClickhouse({ refuses: () => true });
    const { batcher, commits } = batcherOn(ch.client, 3);
    events(40).forEach((e) => batcher.add(e));
    batcher.markOffset({ topic: 't', partition: 2, offset: '40' });
    const before = await rejectedCount();

    await expect(batcher.flush()).rejects.toThrow(/Cannot parse input/);

    expect((await rejectedCount()) - before).toBe(0);
    expect(batcher.getStats()).toEqual({ currentQueueSize: 40, partitionsTracked: 1 });
    expect(commits).toEqual([]);
  });

  test('past the cap with other rows landing: nothing is dropped, the refused and untried rows re-queued', async () => {
    const bad = new Set([1000, 1010, 1020, 1030, 1039]);
    const ch = fakeClickhouse({ refuses: (r) => bad.has(r.entityId as number) });
    const { batcher, commits } = batcherOn(ch.client, 3);
    events(40).forEach((e) => batcher.add(e));
    batcher.markOffset({ topic: 't', partition: 2, offset: '40' });
    const before = await rejectedCount();

    await expect(batcher.flush()).rejects.toThrow(/Cannot parse input/);

    expect(ch.landed.length).toBeGreaterThan(0);
    expect(ch.landed.some((r) => bad.has(r.entityId as number))).toBe(false);
    expect((await rejectedCount()) - before).toBe(0);
    expect(batcher.getStats()).toEqual({
      currentQueueSize: 40 - ch.landed.length,
      partitionsTracked: 1,
    });
    expect(commits).toEqual([]);
  });

  test('a batch refused row by row, under the cap, with nothing landing: nothing is dropped', async () => {
    // With no row landing there is no telling bad rows from a bad table; keep them. A later flush
    // that also carries good rows drops them.
    const ch = fakeClickhouse({ refuses: () => true });
    const { batcher, commits } = batcherOn(ch.client, 10);
    events(5).forEach((e) => batcher.add(e));
    batcher.markOffset({ topic: 't', partition: 2, offset: '5' });
    const before = await rejectedCount();

    await expect(batcher.flush()).rejects.toThrow(/Cannot parse input/);

    expect((await rejectedCount()) - before).toBe(0);
    expect(batcher.getStats()).toEqual({ currentQueueSize: 5, partitionsTracked: 1 });
    expect(commits).toEqual([]);
  });
});

describe('a failure that is not about the rows', () => {
  test('re-queues the whole batch with its offsets, and it lands whole on recovery', async () => {
    let down = true;
    const ch = fakeClickhouse({
      outage: () =>
        down ? Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) : undefined,
    });
    const { batcher, commits } = batcherOn(ch.client);
    const all = events(30);
    all.forEach((e) => batcher.add(e));
    batcher.markOffset({ topic: 't', partition: 0, offset: '30' });
    const before = await rejectedCount();

    await expect(batcher.flush()).rejects.toThrow('socket hang up');
    expect(batcher.getStats()).toEqual({ currentQueueSize: 30, partitionsTracked: 1 });
    expect(commits).toEqual([]);

    down = false;
    await batcher.flush();
    expect(ids(ch.landed)).toEqual(all.map((e) => e.entityId));
    expect(commits).toEqual([new Map([['t:0', '30']])]);
    expect((await rejectedCount()) - before).toBe(0);
  });

  test('a ClickHouse error with a non-data code (memory limit) re-queues, never splits or drops', async () => {
    let down = true;
    const ch = fakeClickhouse({
      outage: () =>
        down
          ? new ClickHouseError({
              message: 'Memory limit exceeded',
              code: '241',
              type: 'MEMORY_LIMIT_EXCEEDED',
            })
          : undefined,
    });
    const { batcher, commits } = batcherOn(ch.client);
    events(30).forEach((e) => batcher.add(e));
    batcher.markOffset({ topic: 't', partition: 0, offset: '30' });

    await expect(batcher.flush()).rejects.toThrow('Memory limit exceeded');
    expect(ch.client.insert).toHaveBeenCalledTimes(1);
    expect(batcher.getStats().currentQueueSize).toBe(30);
    expect(commits).toEqual([]);

    down = false;
    await batcher.flush();
    expect(ch.landed).toHaveLength(30);
  });

  test('TYPE_MISMATCH (a changed column or a throwing materialized view) re-queues, never splits or drops', async () => {
    let down = true;
    const ch = fakeClickhouse({
      outage: () =>
        down
          ? new ClickHouseError({ message: 'Type mismatch', code: '53', type: 'TYPE_MISMATCH' })
          : undefined,
    });
    const { batcher, commits } = batcherOn(ch.client);
    events(30).forEach((e) => batcher.add(e));
    batcher.markOffset({ topic: 't', partition: 0, offset: '30' });
    const before = await rejectedCount();

    await expect(batcher.flush()).rejects.toThrow('Type mismatch');
    expect(ch.client.insert).toHaveBeenCalledTimes(1);
    expect(batcher.getStats()).toEqual({ currentQueueSize: 30, partitionsTracked: 1 });
    expect(commits).toEqual([]);
    expect((await rejectedCount()) - before).toBe(0);

    down = false;
    await batcher.flush();
    expect(ch.landed).toHaveLength(30);
  });

  test('an outage on the first half of a split re-queues both halves, the one still waiting too', async () => {
    // Call 1: the whole batch is refused (row 1037). Call 2, the first half, hits an outage while
    // the second half has not been tried: losing it from the re-queue would commit past it later.
    let down = true;
    const ch = fakeClickhouse({
      refuses: (r) => r.entityId === 1037,
      outage: (call) =>
        down && call === 2 ? Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) : undefined,
    });
    const { batcher, commits } = batcherOn(ch.client);
    const all = events(40);
    all.forEach((e) => batcher.add(e));
    batcher.markOffset({ topic: 't', partition: 0, offset: '40' });

    await expect(batcher.flush()).rejects.toThrow('timeout');
    expect(ch.landed).toEqual([]);
    expect(batcher.getStats()).toEqual({ currentQueueSize: 40, partitionsTracked: 1 });
    expect(commits).toEqual([]);

    down = false;
    await batcher.flush();
    expect(ids(ch.landed)).toEqual(all.map((e) => e.entityId).filter((id) => id !== 1037));
    expect(commits).toEqual([new Map([['t:0', '40']])]);
  });

  test('an outage while isolating a refused row re-queues only what has not landed', async () => {
    // Call 1: the whole batch is refused (row 1037). Call 2 inserts the first half, which lands.
    // Call 3, the second half, hits an outage: only that half may be re-queued, or the first half
    // lands twice; and the offset may not commit until it does land.
    let down = true;
    const ch = fakeClickhouse({
      refuses: (r) => r.entityId === 1037,
      outage: (call) =>
        down && call === 3 ? Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) : undefined,
    });
    const { batcher, commits } = batcherOn(ch.client);
    const all = events(40);
    all.forEach((e) => batcher.add(e));
    batcher.markOffset({ topic: 't', partition: 0, offset: '40' });

    await expect(batcher.flush()).rejects.toThrow('timeout');
    expect(ids(ch.landed)).toEqual(all.slice(0, 20).map((e) => e.entityId));
    expect(batcher.getStats()).toEqual({ currentQueueSize: 20, partitionsTracked: 1 });
    expect(commits).toEqual([]);

    down = false;
    await batcher.flush();
    expect(ids(ch.landed)).toEqual(all.map((e) => e.entityId).filter((id) => id !== 1037));
    expect(commits).toEqual([new Map([['t:0', '40']])]);
  });
});

describe('jobsHandler remix metrics', () => {
  function recorder() {
    const adds: { entityType: string; entityId: unknown; metric: string }[] = [];
    const actions = {
      forMetric: (entityType: string, entityId: unknown) => ({
        as: () => ({ add: (metric: string) => void adds.push({ entityType, entityId, metric }) }),
      }),
    };
    return { adds, actions };
  }
  const pg = { queryOne: async () => ({ userId: 9 }) };
  const record = (remixOfId: unknown) => ({
    userId: 1,
    jobType: 'Comfy',
    remixOfId,
    resourcesUsed: [],
    blobsCount: 2,
  });

  test.each([
    ['the Nullable(String) id ClickHouse sends', '123'],
    ['a number', 123],
  ])('%s emits Image and User remixCount for that image', async (_, remixOfId) => {
    const { adds, actions } = recorder();
    await jobsHandler.process({
      operation: 'create',
      record: record(remixOfId),
      actions,
      pg,
    } as never);
    expect(adds).toEqual([
      { entityType: 'Image', entityId: 123, metric: 'remixCount' },
      { entityType: 'User', entityId: 9, metric: 'remixCount' },
    ]);
  });

  test.each([POISON_ID, '0', '-4', '12.5', 'abc'])(
    'remixOfId %j emits nothing and is counted',
    async (remixOfId) => {
      const { adds, actions } = recorder();
      const before = (await jobsHandlerMetrics.invalidRemixOfId.get()).values[0]?.value ?? 0;
      await jobsHandler.process({
        operation: 'create',
        record: record(remixOfId),
        actions,
        pg,
      } as never);
      expect(adds).toEqual([]);
      expect((await jobsHandlerMetrics.invalidRemixOfId.get()).values[0].value - before).toBe(1);
    }
  );
});
