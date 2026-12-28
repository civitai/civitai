// METRICS_PRIMARY_SWAP_ENABLED: the metric batcher writes to the secondary destination as its
// primary, and the default store gets the best-effort copy. Off by default, and off must insert
// exactly as before.
import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('@/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@clickhouse/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@clickhouse/client')>();
  return { ...actual, createClient: vi.fn(actual.createClient) };
});

import { createClient } from '@clickhouse/client';
import {
  config,
  primarySwapConfig,
  PrimarySwapConfig,
  secondaryClickhouseConfig,
  SecondaryClickhouseConfig,
} from '@/config';
import { secondaryTeeMetrics } from '@/metrics';
import { EventProcessor } from '@/services/event-processor';
import { BatcherBackpressureError, MetricEventBatcher } from '@/services/metric-event-batcher';
import { createMetricWriteRouting } from '@/services/metric-write-routing';
import { MetricEventRow, SecondaryMetricTee } from '@/services/secondary-metric-tee';
import type { MetricEvent } from '@/types/events';

type InsertArgs = Record<string, unknown> & { values: unknown[] };

const NEVER = new Promise<never>(() => undefined);

function fakeClient(behaviour: (call: number) => Promise<unknown> = async () => undefined) {
  const inserts: InsertArgs[] = [];
  const client = {
    insert: vi.fn((args: InsertArgs) => {
      inserts.push(args);
      return behaviour(inserts.length);
    }),
    close: vi.fn(async () => undefined),
  };
  return { client, inserts };
}

/** Pairwise-distinct fields; userId never the batcher's default 0. */
function events(n: number, seed: number): MetricEvent[] {
  return Array.from({ length: n }, (_, i) => ({
    entityId: 1000 * seed + i + 7,
    entityType: i % 2 ? 'Image' : 'Model',
    metricType: i % 3 ? 'Like' : 'Collection',
    metricValue: i % 2 ? -1 : 1,
    userId: 70_000 + seed * 100 + i,
    timestamp: new Date(Date.UTC(2026, 1, 3, 4, 5, i)),
  }));
}

function rows(n: number, seed: number): MetricEventRow[] {
  // events() sets every field, so none of these is ever null or undefined.
  return events(n, seed).map((e) => ({
    entityId: e.entityId!,
    entityType: e.entityType,
    metricType: e.metricType,
    metricValue: e.metricValue,
    userId: e.userId!,
    createdAt: e.timestamp!,
  }));
}

// Distinct from every default: database 'metrics', table 'entityMetricEvents_month'.
const secondaryCfg: SecondaryClickhouseConfig = {
  enabled: false,
  url: 'http://selfhosted.example:8123',
  username: 'writer_user',
  password: 'writer_pass',
  database: 'swap_db',
  maxQueueRows: 1000,
};
const SWAP_ON: PrimarySwapConfig = { enabled: true };
const SWAP_OFF: PrimarySwapConfig = { enabled: false };
const TABLE = 'swap_events_table';
const DEFAULT_URL = 'http://default.example:8123';

/** A routing whose created clients are fakes, in creation order: when swapped, [0] the primary, [1] the copy. */
function routed(
  swap: PrimarySwapConfig,
  cfg: SecondaryClickhouseConfig = secondaryCfg,
  teeHandlerInserts = false
) {
  const shared = fakeClient();
  const made: ReturnType<typeof fakeClient>[] = [];
  const make = vi.fn((_opts: Record<string, unknown>) => {
    const c = fakeClient();
    made.push(c);
    return c.client;
  });
  const routing = createMetricWriteRouting(
    shared.client as never,
    swap,
    cfg,
    TABLE,
    DEFAULT_URL,
    make as never,
    teeHandlerInserts
  );
  const batcher = new MetricEventBatcher(
    routing.primary,
    60_000,
    10_000,
    500_000,
    routing.secondary,
    undefined,
    routing.primaryInsert
  );
  const commits: Map<string, string>[] = [];
  batcher.onFlushed((s) => void commits.push(s));
  return { shared, made, make, routing, batcher, commits };
}

const originalSecondary = config.clickhouse.secondary;
const originalSwap = config.clickhouse.primarySwap;
const originalTeeHandlerInserts = config.clickhouse.teeHandlerInserts;
afterEach(() => {
  config.clickhouse.secondary = originalSecondary;
  config.clickhouse.primarySwap = originalSwap;
  config.clickhouse.teeHandlerInserts = originalTeeHandlerInserts;
  vi.mocked(createClient).mockClear();
});

describe('config', () => {
  test('the swap is on only when exactly "true"', () => {
    expect(primarySwapConfig({}).enabled).toBe(false);
    expect(primarySwapConfig({ METRICS_PRIMARY_SWAP_ENABLED: '1' }).enabled).toBe(false);
    expect(primarySwapConfig({ METRICS_PRIMARY_SWAP_ENABLED: 'TRUE' }).enabled).toBe(false);
    expect(primarySwapConfig({ METRICS_PRIMARY_SWAP_ENABLED: 'true' }).enabled).toBe(true);
  });

  test('the process default (no env) is off', async () => {
    vi.stubEnv('METRICS_PRIMARY_SWAP_ENABLED', '');
    vi.resetModules();
    try {
      const fresh = await import('@/config');
      expect(fresh.config.clickhouse.primarySwap.enabled).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe('swap off: inserts exactly as before', () => {
  test('primary is the shared client, inserted with the unchanged args; no client created', async () => {
    const r = routed(SWAP_OFF);
    expect(r.routing.swapped).toBe(false);
    expect(r.routing.primary).toBe(r.shared.client);
    expect(r.routing.primaryInsert).toBeUndefined();
    expect(r.routing.secondary).toBeNull();
    expect(r.make).not.toHaveBeenCalled();

    for (const e of events(3, 1)) r.batcher.add(e);
    r.batcher.markOffset({ topic: 't', partition: 0, offset: '5' });
    await r.batcher.flush();
    expect(r.shared.inserts).toHaveLength(1);
    // Exact keys: nothing added, in particular no clickhouse_settings.
    expect(r.shared.inserts[0]).toStrictEqual({
      table: config.clickhouse.metricEventsTable,
      values: rows(3, 1),
      format: 'JSONEachRow',
    });
    expect(r.commits).toEqual([new Map([['t:0', '5']])]);
    await r.routing.close();
    expect(r.shared.client.close).not.toHaveBeenCalled();
  });

  test('with the tee on, the copy still goes to the secondary, with no client insert_quorum', async () => {
    const r = routed(SWAP_OFF, { ...secondaryCfg, enabled: true });
    expect(r.routing.secondary).toBeInstanceOf(SecondaryMetricTee);
    expect(r.make).toHaveBeenCalledTimes(1);
    for (const e of events(2, 2)) r.batcher.add(e);
    await r.batcher.flush();
    await (r.routing.secondary as SecondaryMetricTee).idle();
    expect(r.shared.inserts.map((i) => i.values)).toEqual([rows(2, 2)]);
    expect(r.made[0].inserts).toHaveLength(1);
    expect(r.made[0].inserts[0].table).toBe('swap_db.swap_events_table');
    expect(r.made[0].inserts[0]).not.toHaveProperty('clickhouse_settings');
  });

  test("handler rows go to the batcher's own forward tee, behind the handler switch", async () => {
    expect(routed(SWAP_OFF, { ...secondaryCfg, enabled: true }, false).routing.handlerRows).toBe(
      undefined
    );
    expect(routed(SWAP_OFF, secondaryCfg, true).routing.handlerRows).toBeUndefined();

    const r = routed(SWAP_OFF, { ...secondaryCfg, enabled: true }, true);
    expect(r.make).toHaveBeenCalledTimes(1);
    const handlerRows = rows(2, 32);
    r.routing.handlerRows!(handlerRows);
    await (r.routing.secondary as SecondaryMetricTee).idle();
    expect(r.made[0].inserts.map((i) => [i.table, i.values])).toEqual([
      ['swap_db.swap_events_table', handlerRows],
    ]);
    expect(r.shared.inserts).toHaveLength(0);
  });

  test('EventProcessor: the batcher inserts through the processor client', () => {
    config.clickhouse.secondary = { ...secondaryCfg, enabled: false };
    config.clickhouse.primarySwap = SWAP_OFF;
    const p = new EventProcessor(1) as unknown as {
      chClient: unknown;
      metricBatcher: { chClient: unknown; secondary: unknown; primaryInsert: unknown };
    };
    expect(vi.mocked(createClient)).toHaveBeenCalledTimes(1);
    expect(p.metricBatcher.chClient).toBe(p.chClient);
    expect(p.metricBatcher.secondary).toBeNull();
    expect(p.metricBatcher.primaryInsert).toBeUndefined();
  });

  test('swap requested without a secondary URL stays unswapped', () => {
    const r = routed(SWAP_ON, { ...secondaryCfg, url: '' });
    expect(r.routing.swapped).toBe(false);
    expect(r.routing.primary).toBe(r.shared.client);
    expect(r.routing.primaryInsert).toBeUndefined();
    expect(r.make).not.toHaveBeenCalled();
  });

  test('swap with a malformed secondary URL stays unswapped (real client factory)', () => {
    const shared = fakeClient();
    const routing = createMetricWriteRouting(
      shared.client as never,
      SWAP_ON,
      { ...secondaryCfg, url: 'selfhosted-no-scheme:8123' },
      TABLE,
      DEFAULT_URL
    );
    expect(routing.swapped).toBe(false);
    expect(routing.primary).toBe(shared.client);
  });
});

describe('swap on', () => {
  test('a new write client from the secondary settings, request_timeout 180s', () => {
    const r = routed(SWAP_ON);
    expect(r.routing.swapped).toBe(true);
    // The primary, the copy to the default store, and the handler-row tee (always built swapped).
    expect(r.make).toHaveBeenCalledTimes(3);
    expect(r.make.mock.calls[0][0]).toStrictEqual({
      url: 'http://selfhosted.example:8123',
      username: 'writer_user',
      password: 'writer_pass',
      database: 'swap_db',
      request_timeout: 180_000,
    });
    // The copy to the default store: its own small client, the shared one is never closed by it.
    expect(r.make.mock.calls[1][0]).toStrictEqual({
      url: DEFAULT_URL,
      request_timeout: 10_000,
      max_open_connections: 2,
    });
    expect(r.routing.primary).toBe(r.made[0].client);
    expect(r.routing.primary).not.toBe(r.shared.client);
    // The copy's bound: twice the batcher's 500k queue cap, whatever the configured tee bound.
    const copyOpts = (r.routing.secondary as unknown as { opts: { maxQueueRows: number } }).opts;
    expect(copyOpts.maxQueueRows).toBe(1_000_000);
  });

  test('primary rows go to the new client; the same rows are copied to the default store', async () => {
    const r = routed(SWAP_ON);
    for (const e of events(4, 3)) r.batcher.add(e);
    r.batcher.markOffset({ topic: 'm', partition: 2, offset: '88' });
    await r.batcher.flush();
    await (r.routing.secondary as SecondaryMetricTee).idle();

    expect(r.shared.inserts).toHaveLength(0);
    expect(r.made[0].inserts).toHaveLength(1);
    expect(r.made[0].inserts[0]).toStrictEqual({
      table: 'swap_db.swap_events_table',
      values: rows(4, 3),
      format: 'JSONEachRow',
    });

    expect(r.made[1].inserts).toHaveLength(1);
    const copy = r.made[1].inserts[0];
    expect(copy.table).toBe(TABLE);
    expect(copy.values).toEqual(rows(4, 3));
    expect(copy.format).toBe('JSONEachRow');
    // No insert_quorum (or any setting) in either direction: the server profile owns it.
    expect(copy).not.toHaveProperty('clickhouse_settings');
    expect(r.commits).toEqual([new Map([['m:2', '88']])]);
  });

  test('a primary failure re-queues, commits nothing, copies nothing; recovery sends the same rows', async () => {
    let fail = true;
    const r = routed(SWAP_ON);
    r.made[0].client.insert.mockImplementation((args: InsertArgs) => {
      r.made[0].inserts.push(args);
      return fail ? Promise.reject(new Error('self-hosted down')) : Promise.resolve();
    });

    for (const e of events(3, 4)) r.batcher.add(e);
    r.batcher.markOffset({ topic: 'm', partition: 1, offset: '10' });
    await expect(r.batcher.flush()).rejects.toThrow('self-hosted down');
    await (r.routing.secondary as SecondaryMetricTee).idle();

    expect(r.commits).toEqual([]);
    expect(r.batcher.getStats().currentQueueSize).toBe(3);
    expect(r.made[1].inserts).toHaveLength(0);
    expect(r.shared.inserts).toHaveLength(0);

    fail = false;
    await r.batcher.flush();
    await (r.routing.secondary as SecondaryMetricTee).idle();
    expect(r.made[0].inserts.map((i) => i.values)).toEqual([rows(3, 4), rows(3, 4)]);
    expect(r.commits).toEqual([new Map([['m:1', '10']])]);
    expect(r.made[1].inserts.map((i) => i.values)).toEqual([rows(3, 4)]);
  });

  test('a down primary applies backpressure instead of dropping', async () => {
    const shared = fakeClient();
    const primary = fakeClient(async () => Promise.reject(new Error('self-hosted down')));
    const make = vi.fn(() => primary.client);
    const routing = createMetricWriteRouting(
      shared.client as never,
      SWAP_ON,
      secondaryCfg,
      TABLE,
      DEFAULT_URL,
      make as never
    );
    const batcher = new MetricEventBatcher(
      routing.primary,
      60_000,
      10_000,
      4,
      null,
      undefined,
      routing.primaryInsert
    );
    for (const e of events(4, 5)) batcher.add(e);
    await expect(batcher.flush()).rejects.toThrow('self-hosted down');
    expect(() => batcher.add(events(1, 6)[0])).toThrow(BatcherBackpressureError);
    expect(batcher.getStats().currentQueueSize).toBe(4);
  });

  for (const [name, behaviour] of [
    ['throws', async () => Promise.reject(new Error('default store down'))],
    ['hangs', () => NEVER],
  ] as const) {
    test(`the copy to the default store ${name}: flush settles, primary and commit happen`, async () => {
      const r = routed(SWAP_ON);
      r.made[1].client.insert.mockImplementation((args: InsertArgs) => {
        r.made[1].inserts.push(args);
        return behaviour();
      });
      for (const e of events(2, 7)) r.batcher.add(e);
      r.batcher.markOffset({ topic: 'm', partition: 0, offset: '3' });
      await expect(r.batcher.flush()).resolves.toBeUndefined();
      expect(r.made[0].inserts.map((i) => i.values)).toEqual([rows(2, 7)]);
      expect(r.commits).toEqual([new Map([['m:0', '3']])]);
      await new Promise((res) => setImmediate(res));
      expect(r.made[1].inserts).toHaveLength(1);
      await (r.routing.secondary as SecondaryMetricTee).stop(50);
    });
  }

  test('close() closes the swapped primary client, never the shared one', async () => {
    const r = routed(SWAP_ON);
    await r.routing.close();
    expect(r.made[0].client.close).toHaveBeenCalledTimes(1);
    expect(r.shared.client.close).not.toHaveBeenCalled();
  });

  test('EventProcessor: the batcher inserts through a new client, not the processor client', () => {
    config.clickhouse.secondary = { ...secondaryCfg, enabled: false };
    config.clickhouse.primarySwap = SWAP_ON;
    const p = new EventProcessor(1) as unknown as {
      chClient: unknown;
      metricBatcher: {
        chClient: unknown;
        secondary: unknown;
        primaryInsert: { table: string };
      };
    };
    // Processor client, swapped primary, copy to the default store, handler-row tee.
    expect(vi.mocked(createClient)).toHaveBeenCalledTimes(4);
    expect(p.metricBatcher.chClient).not.toBe(p.chClient);
    expect(p.metricBatcher.chClient).toBe(vi.mocked(createClient).mock.results[1].value);
    expect(p.metricBatcher.secondary).toBeInstanceOf(SecondaryMetricTee);
    expect(p.metricBatcher.primaryInsert.table).toBe(
      `swap_db.${config.clickhouse.metricEventsTable}`
    );
  });

  test('with the forward tee ALSO enabled, no forward tee is built and nothing is double-written', async () => {
    const r = routed(SWAP_ON, { ...secondaryCfg, enabled: true });
    // Exactly the swapped primary, the copy to the default store and the handler-row tee: no
    // forward tee. The handler-row tee is the only other client toward the secondary store.
    expect(r.make).toHaveBeenCalledTimes(3);
    expect(r.make.mock.calls.filter(([o]) => o.url === secondaryCfg.url)).toHaveLength(2);
    expect(r.routing.secondary).toBeInstanceOf(SecondaryMetricTee);

    for (const e of events(3, 8)) r.batcher.add(e);
    await r.batcher.flush();
    await (r.routing.secondary as SecondaryMetricTee).idle();

    const all = [r.shared, ...r.made].flatMap((c) => c.inserts);
    expect(all.filter((i) => i.table === 'swap_db.swap_events_table')).toHaveLength(1);
    expect(r.made[0].inserts.map((i) => i.values)).toEqual([rows(3, 8)]);
    expect(r.made[1].inserts.map((i) => [i.table, i.values])).toEqual([[TABLE, rows(3, 8)]]);
    expect(r.shared.inserts).toHaveLength(0);
  });

  test('a recovered backlog above the configured copy bound reaches the default store whole', async () => {
    // The production default bound, which the backlog below overshoots.
    const cfg = { ...secondaryCfg, maxQueueRows: secondaryClickhouseConfig({}).maxQueueRows };
    expect(cfg.maxQueueRows).toBe(200_000);

    let down = true;
    const shared = fakeClient();
    const primary = fakeClient(async () => {
      if (down) throw new Error('self-hosted down');
    });
    const copy = fakeClient();
    const handlerTee = fakeClient();
    const created = [primary, copy, handlerTee];
    const make = vi.fn(() => created.shift()!.client);
    const routing = createMetricWriteRouting(
      shared.client as never,
      SWAP_ON,
      cfg,
      TABLE,
      DEFAULT_URL,
      make as never
    );
    // maxBatchSize above the backlog, so add() never starts a flush of its own; default queue cap.
    const batcher = new MetricEventBatcher(
      routing.primary,
      60_000,
      1_000_000,
      undefined,
      routing.secondary,
      undefined,
      routing.primaryInsert
    );
    const droppedBefore = await counter(secondaryTeeMetrics.rowsDropped, { reason: 'overflow' });

    for (const e of events(130_003, 11)) batcher.add(e);
    await expect(batcher.flush()).rejects.toThrow('self-hosted down');
    for (const e of events(110_011, 12)) batcher.add(e);
    down = false;
    await batcher.flush();
    await (routing.secondary as SecondaryMetricTee).idle();

    const landed = primary.inserts[primary.inserts.length - 1].values;
    expect(landed).toHaveLength(240_014);
    const copied = copy.inserts.flatMap((i) => i.values);
    expect(copied).toHaveLength(240_014);
    expect(copied.every((row, k) => row === landed[k])).toBe(true);
    expect(
      (await counter(secondaryTeeMetrics.rowsDropped, { reason: 'overflow' })) - droppedBefore
    ).toBe(0);
  });

  test('handler rows: a tee of their own toward the secondary store; the copy to the default store gets none', async () => {
    const r = routed(SWAP_ON, secondaryCfg, true);
    // The swapped primary, the copy to the default store, then the handler-row tee.
    expect(r.make).toHaveBeenCalledTimes(3);
    expect(r.make.mock.calls[2][0]).toMatchObject({
      url: 'http://selfhosted.example:8123',
      username: 'writer_user',
      password: 'writer_pass',
      database: 'swap_db',
    });
    const handlerRows = rows(3, 31);
    r.routing.handlerRows!(handlerRows);
    await (r.routing.secondary as SecondaryMetricTee).idle();
    await r.routing.close();

    expect(r.made[2].inserts.map((i) => [i.table, i.values])).toEqual([
      ['swap_db.swap_events_table', handlerRows],
    ]);
    expect(r.made[2].inserts[0]).not.toHaveProperty('clickhouse_settings');
    expect(r.made[1].inserts).toHaveLength(0);
    expect(r.made[0].inserts).toHaveLength(0);
    expect(r.shared.inserts).toHaveLength(0);
    // close() drained and closed the handler-row tee's client and the primary, not the shared one.
    expect(r.made[2].client.close).toHaveBeenCalledTimes(1);
    expect(r.made[0].client.close).toHaveBeenCalledTimes(1);
    expect(r.shared.client.close).not.toHaveBeenCalled();
  });

  test('handler rows with the handler switch OFF still reach the secondary store under the swap', async () => {
    // The secondary store is the batcher's primary while swapped: without handler rows it would
    // silently miss them, so the handler switch does not gate the tee here.
    const r = routed(SWAP_ON, { ...secondaryCfg, enabled: true }, false);
    expect(r.routing.handlerRows).toBeTypeOf('function');
    expect(r.make).toHaveBeenCalledTimes(3);
    const handlerRows = rows(2, 33);
    r.routing.handlerRows!(handlerRows);
    await r.routing.close();
    expect(r.made[2].inserts.map((i) => [i.table, i.values])).toEqual([
      ['swap_db.swap_events_table', handlerRows],
    ]);
    expect(r.made[1].inserts).toHaveLength(0);
    expect(r.made[0].inserts).toHaveLength(0);
    expect(r.shared.inserts).toHaveLength(0);
  });

  // swap x handler switch, tee configured on. Literal expectations: [handlerRows teed, clients made].
  for (const [swap, handlerSwitch, teed, clients] of [
    [SWAP_OFF, false, false, 1],
    [SWAP_OFF, true, true, 1],
    [SWAP_ON, false, true, 3],
    [SWAP_ON, true, true, 3],
  ] as const) {
    test(`routing matrix: swap ${swap.enabled ? 'on' : 'off'} x handler switch ${
      handlerSwitch ? 'on' : 'off'
    }`, async () => {
      const r = routed(swap, { ...secondaryCfg, enabled: true }, handlerSwitch);
      expect(r.make).toHaveBeenCalledTimes(clients);
      expect(r.routing.handlerRows !== undefined).toBe(teed);
      if (!teed) return;
      const handlerRows = rows(1, 34);
      r.routing.handlerRows!(handlerRows);
      if (swap.enabled) await r.routing.close();
      else await (r.routing.secondary as SecondaryMetricTee).idle();
      // Always the secondary store's client (the last one made), never the default store.
      expect(r.made[clients - 1].inserts.map((i) => [i.table, i.values])).toEqual([
        ['swap_db.swap_events_table', handlerRows],
      ]);
      expect(r.shared.inserts).toHaveLength(0);
    });
  }

  test('EventProcessor: handler rows go to the secondary store, never into the copy to the default store', () => {
    // Handlers insert their rows into the default store themselves (they also read that table
    // back), so under the swap their tee must still point at the secondary store: the copy to the
    // default store would write those rows there a second time and the secondary would get none.
    config.clickhouse.secondary = { ...secondaryCfg, enabled: false };
    config.clickhouse.primarySwap = SWAP_ON;
    config.clickhouse.teeHandlerInserts = true;
    const sinks: { sink: unknown; rows: unknown }[] = [];
    const enqueue = vi
      .spyOn(SecondaryMetricTee.prototype, 'enqueue')
      .mockImplementation(function (this: unknown, r) {
        sinks.push({ sink: this, rows: r });
      });
    try {
      const p = new EventProcessor(1) as unknown as {
        teeMetricRows: ((r: unknown[]) => void) | undefined;
        metricBatcher: { secondary: unknown };
      };
      expect(p.teeMetricRows).toBeTypeOf('function');
      const handlerRows = rows(2, 21);
      p.teeMetricRows!(handlerRows);

      expect(sinks).toHaveLength(1);
      expect(sinks[0].rows).toBe(handlerRows);
      expect(sinks[0].sink).not.toBe(p.metricBatcher.secondary);
      expect((sinks[0].sink as { opts: { table: string } }).opts.table).toBe(
        `swap_db.${config.clickhouse.metricEventsTable}`
      );
    } finally {
      enqueue.mockRestore();
    }
  });

  test('EventProcessor.stop() closes the swapped write client and the shared client', async () => {
    config.clickhouse.secondary = { ...secondaryCfg, enabled: false };
    config.clickhouse.primarySwap = SWAP_ON;
    const p = new EventProcessor(1);
    const internals = p as unknown as {
      chClient: { close(): Promise<void> };
      metricBatcher: { chClient: { close(): Promise<void> } };
      pgPool: unknown;
      redisCache: unknown;
      excludedUsers: unknown;
    };
    // Nothing was started; stub the parts that would need a live connection to stop.
    internals.pgPool = { end: vi.fn(async () => undefined) };
    internals.redisCache = { disconnect: vi.fn(async () => undefined) };
    internals.excludedUsers = { stop: vi.fn() };
    const writeClose = vi.spyOn(internals.metricBatcher.chClient, 'close');
    const sharedClose = vi.spyOn(internals.chClient, 'close');
    expect(internals.metricBatcher.chClient).not.toBe(internals.chClient);

    await p.stop();
    expect(writeClose).toHaveBeenCalledTimes(1);
    expect(sharedClose).toHaveBeenCalledTimes(1);
  });

  test('EventProcessor.stop(): a failed final flush still closes the routing, and the error propagates', async () => {
    config.clickhouse.secondary = { ...secondaryCfg, enabled: false };
    config.clickhouse.primarySwap = SWAP_ON;
    const p = new EventProcessor(1);
    const internals = p as unknown as {
      metricBatcher: { stop(): Promise<void> };
      writeRouting: { close(): Promise<void> };
      pgPool: unknown;
      redisCache: unknown;
      excludedUsers: unknown;
    };
    internals.pgPool = { end: vi.fn(async () => undefined) };
    internals.redisCache = { disconnect: vi.fn(async () => undefined) };
    internals.excludedUsers = { stop: vi.fn() };
    vi.spyOn(internals.metricBatcher, 'stop').mockRejectedValue(new Error('final flush failed'));
    const routingClose = vi.spyOn(internals.writeRouting, 'close');

    await expect(p.stop()).rejects.toThrow('final flush failed');
    expect(routingClose).toHaveBeenCalledTimes(1);
  });
});

async function counter(
  c: { get(): Promise<{ values: { value: number; labels: object }[] }> },
  labels: object = {}
) {
  const { values } = await c.get();
  return values.find((v) => JSON.stringify(v.labels) === JSON.stringify(labels))?.value ?? 0;
}
