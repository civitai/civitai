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
import { config, primarySwapConfig, PrimarySwapConfig, SecondaryClickhouseConfig } from '@/config';
import { EventProcessor } from '@/services/event-processor';
import { BatcherBackpressureError, MetricEventBatcher } from '@/services/metric-event-batcher';
import { createMetricWriteRouting } from '@/services/metric-write-routing';
import { SecondaryMetricTee } from '@/services/secondary-metric-tee';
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

function rows(n: number, seed: number) {
  return events(n, seed).map((e) => ({
    entityId: e.entityId,
    entityType: e.entityType,
    metricType: e.metricType,
    metricValue: e.metricValue,
    userId: e.userId,
    createdAt: e.timestamp,
  }));
}

// Distinct from every default: database 'metrics', table 'entityMetricEvents_month', timeout 180s.
const secondaryCfg: SecondaryClickhouseConfig = {
  enabled: false,
  url: 'http://selfhosted.example:8123',
  username: 'writer_user',
  password: 'writer_pass',
  database: 'swap_db',
  maxQueueRows: 1000,
};
const SWAP_ON: PrimarySwapConfig = { enabled: true, requestTimeoutMs: 240_000 };
const SWAP_OFF: PrimarySwapConfig = { enabled: false, requestTimeoutMs: 240_000 };
const TABLE = 'swap_events_table';
const DEFAULT_URL = 'http://default.example:8123';

/** A routing whose created clients are fakes: [0] the swapped primary, [1] the default-store copy. */
function routed(swap: PrimarySwapConfig, cfg: SecondaryClickhouseConfig = secondaryCfg) {
  const shared = fakeClient();
  const made = [fakeClient(), fakeClient()];
  const make = vi.fn((_opts: Record<string, unknown>) => made[make.mock.calls.length - 1].client);
  const routing = createMetricWriteRouting(
    shared.client as never,
    swap,
    cfg,
    TABLE,
    DEFAULT_URL,
    make as never
  );
  const batcher = new MetricEventBatcher(
    routing.primary,
    60_000,
    10_000,
    500_000,
    routing.secondary,
    routing.primaryInsert
  );
  const commits: Map<string, string>[] = [];
  batcher.onFlushed((s) => void commits.push(s));
  return { shared, made, make, routing, batcher, commits };
}

const originalSecondary = config.clickhouse.secondary;
const originalSwap = config.clickhouse.primarySwap;
afterEach(() => {
  config.clickhouse.secondary = originalSecondary;
  config.clickhouse.primarySwap = originalSwap;
  vi.mocked(createClient).mockClear();
});

describe('config', () => {
  test('the swap is on only when exactly "true"', () => {
    expect(primarySwapConfig({}).enabled).toBe(false);
    expect(primarySwapConfig({ METRICS_PRIMARY_SWAP_ENABLED: '1' }).enabled).toBe(false);
    expect(primarySwapConfig({ METRICS_PRIMARY_SWAP_ENABLED: 'TRUE' }).enabled).toBe(false);
    expect(primarySwapConfig({ METRICS_PRIMARY_SWAP_ENABLED: 'true' }).enabled).toBe(true);
  });

  test('the request timeout defaults to 180s and is always above the 120s quorum timeout', () => {
    expect(primarySwapConfig({}).requestTimeoutMs).toBe(180_000);
    const t = (v: string) =>
      primarySwapConfig({ METRICS_PRIMARY_SWAP_REQUEST_TIMEOUT_MS: v }).requestTimeoutMs;
    expect(t('300000')).toBe(300_000);
    expect(t('120001')).toBe(120_001);
    expect(t('120000')).toBe(180_000);
    expect(t('30000')).toBe(180_000);
    expect(t('abc')).toBe(180_000);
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

  test('with the tee on, the copy still goes to the secondary with insert_quorum=2', async () => {
    const r = routed(SWAP_OFF, { ...secondaryCfg, enabled: true });
    expect(r.routing.secondary).toBeInstanceOf(SecondaryMetricTee);
    expect(r.make).toHaveBeenCalledTimes(1);
    for (const e of events(2, 2)) r.batcher.add(e);
    await r.batcher.flush();
    await (r.routing.secondary as SecondaryMetricTee).idle();
    expect(r.shared.inserts.map((i) => i.values)).toEqual([rows(2, 2)]);
    expect(r.made[0].inserts).toHaveLength(1);
    expect(r.made[0].inserts[0].table).toBe('swap_db.swap_events_table');
    expect(r.made[0].inserts[0].clickhouse_settings).toEqual({ insert_quorum: '2' });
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
  test('a new write client from the secondary settings, request_timeout above 120s', () => {
    const r = routed(SWAP_ON);
    expect(r.routing.swapped).toBe(true);
    expect(r.make).toHaveBeenCalledTimes(2);
    expect(r.make.mock.calls[0][0]).toStrictEqual({
      url: 'http://selfhosted.example:8123',
      username: 'writer_user',
      password: 'writer_pass',
      database: 'swap_db',
      request_timeout: 240_000,
    });
    expect(r.make.mock.calls[0][0].request_timeout).toBeGreaterThan(120_000);
    // The copy to the default store: its own small client, the shared one is never closed by it.
    expect(r.make.mock.calls[1][0]).toStrictEqual({
      url: DEFAULT_URL,
      request_timeout: 10_000,
      max_open_connections: 2,
    });
    expect(r.routing.primary).toBe(r.made[0].client);
    expect(r.routing.primary).not.toBe(r.shared.client);
  });

  test('the default request timeout reaches the write client as 180s', () => {
    const r = routed(primarySwapConfig({ METRICS_PRIMARY_SWAP_ENABLED: 'true' }));
    expect(r.make.mock.calls[0][0].request_timeout).toBe(180_000);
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
      clickhouse_settings: { insert_quorum: '2' },
    });

    expect(r.made[1].inserts).toHaveLength(1);
    const copy = r.made[1].inserts[0];
    expect(copy.table).toBe(TABLE);
    expect(copy.values).toEqual(rows(4, 3));
    expect(copy.format).toBe('JSONEachRow');
    // No insert_quorum (or any setting) toward the default store.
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
    expect(vi.mocked(createClient)).toHaveBeenCalledTimes(3);
    expect(p.metricBatcher.chClient).not.toBe(p.chClient);
    expect(p.metricBatcher.chClient).toBe(vi.mocked(createClient).mock.results[1].value);
    expect(p.metricBatcher.secondary).toBeInstanceOf(SecondaryMetricTee);
    expect(p.metricBatcher.primaryInsert.table).toBe(
      `swap_db.${config.clickhouse.metricEventsTable}`
    );
  });
});
