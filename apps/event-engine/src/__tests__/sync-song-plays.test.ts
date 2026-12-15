import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetModules();
});

const NOW = new Date('2026-12-14T12:00:00Z');

type Answers = {
  window?: { n: string; latest: number };
  plays?: { entityId: number; userId: number; ts: number }[];
  stale?: { entityId: number; day: string; total: string }[];
  failOn?: 'window' | 'insert' | 'cache';
};

function harness(answers: Answers, opts: { tee?: boolean } = {}) {
  const queries: string[] = [];
  const inserts: { table: string; rows: Record<string, unknown>[] }[] = [];
  const teed: unknown[][] = [];
  const cached: unknown[] = [];
  const ch = {
    query: async (sql: string) => {
      queries.push(sql);
      if (sql.includes('count() AS n')) {
        if (answers.failOn === 'window') throw new Error('ch down');
        // ClickHouse's real answer for no rows: count 0 and max() at the epoch, never NULL.
        return [answers.window ?? { n: '0', latest: 0 }];
      }
      if (sql.includes('LEFT JOIN')) return answers.stale ?? [];
      if (sql.includes('NOT IN')) return answers.plays ?? [];
      throw new Error(`unexpected query: ${sql}`);
    },
    insert: async (table: string, rows: Record<string, unknown>[]) => {
      if (answers.failOn === 'insert') throw new Error('no grant');
      inserts.push({ table, rows });
    },
  };
  const actions = {
    incMetricCache: async (update: unknown) => {
      if (answers.failOn === 'cache') throw new Error('redis down');
      cached.push(update);
    },
  };
  const ctx: Record<string, unknown> = { data: {}, ch, actions };
  if (opts.tee)
    ctx.teeMetricRows = (rows: unknown[]) => {
      teed.push(rows);
    };
  return { ctx, queries, inserts, teed, cached };
}

async function load() {
  vi.useFakeTimers({ now: NOW });
  vi.stubEnv('CLICKHOUSE_METRIC_EVENTS_TABLE', 'entityMetricEvents_month');
  return (await import('@/handlers/manual/sync-song-plays')).syncSongPlays;
}

const playsQuery = (queries: string[]) =>
  queries.find((q) => q.includes('NOT IN') && !q.includes('LEFT JOIN')) ?? '';

test('with no plays copied yet, the window starts at the first recorded play', async () => {
  const handler = await load();
  const h = harness({});

  await handler.process(h.ctx as never);

  const sql = playsQuery(h.queries);
  expect(sql).toContain("createdAt >= toDateTime('2026-12-01 00:00:00', 'UTC')");
  expect(sql).toContain("createdAt < toDateTime('2026-12-14 11:58:00', 'UTC')");
});

test('after a recent copy, the window reaches back three hours for late tracker rows', async () => {
  const handler = await load();
  const latest = Date.parse('2026-12-14T11:55:00Z') / 1000;
  const h = harness({ window: { n: '42', latest } });

  await handler.process(h.ctx as never);

  expect(playsQuery(h.queries)).toContain("createdAt >= toDateTime('2026-12-14 09:00:00', 'UTC')");
});

test('after an outage, the window restarts ten minutes before the newest copied play', async () => {
  const handler = await load();
  const latest = Date.parse('2026-12-10T08:00:00Z') / 1000;
  const h = harness({ window: { n: '7', latest } });

  await handler.process(h.ctx as never);

  expect(playsQuery(h.queries)).toContain("createdAt >= toDateTime('2026-12-10 07:50:00', 'UTC')");
});

test('only plays missing from the metric table are read, logged-out ones matched as -1', async () => {
  const handler = await load();
  const h = harness({});

  await handler.process(h.ctx as never);

  const sql = playsQuery(h.queries);
  expect(sql).toContain('if(userId = 0, -1, userId) AS userId');
  expect(sql).toMatch(
    /\(entityId, userId, createdAt\) NOT IN \(\s*SELECT entityId, userId, createdAt\s*FROM entityMetricEvents_month/
  );
});

test('new plays go to the configured table as Image Play rows, the metric cache and the tee', async () => {
  const handler = await load();
  const ts = Date.parse('2026-12-14T10:00:05Z') / 1000;
  const h = harness(
    {
      plays: [
        { entityId: 5, userId: 77, ts },
        { entityId: 6, userId: -1, ts },
      ],
    },
    { tee: true }
  );

  await handler.process(h.ctx as never);

  expect(h.inserts.map((i) => i.table)).toEqual(['entityMetricEvents_month']);
  expect(h.inserts[0].rows).toEqual([
    {
      entityType: 'Image',
      entityId: 5,
      userId: 77,
      metricType: 'Play',
      metricValue: 1,
      createdAt: new Date(ts * 1000),
    },
    {
      entityType: 'Image',
      entityId: 6,
      userId: -1,
      metricType: 'Play',
      metricValue: 1,
      createdAt: new Date(ts * 1000),
    },
  ]);
  expect(h.teed).toEqual([h.inserts[0].rows]);
  // The cards read counts from the metric cache, which ClickHouse inserts alone never update.
  expect(h.cached).toEqual([h.inserts[0].rows]);
});

test('stale sealed days are rewritten from whole days with the seal rules, and their songs re-totalled', async () => {
  const handler = await load();
  const h = harness({
    stale: [
      { entityId: 5, day: '2026-12-02', total: '3' },
      { entityId: 5, day: '2026-12-03', total: '1' },
      { entityId: 9, day: '2026-12-03', total: '2' },
    ],
  });

  await handler.process(h.ctx as never);

  const sql = h.queries.find((q) => q.includes('LEFT JOIN')) ?? '';
  expect(sql).toContain(
    'createdAt >= toDateTime(today() - 31) AND createdAt < toDateTime(today() - 1)'
  );
  expect(sql).toContain('argMax(metricValue, version)');
  expect(sql).toContain(
    'userId NOT IN (SELECT userId FROM metricExcludedUsers FINAL WHERE active = 1)'
  );
  expect(sql).toContain('WHERE h.total != m.total');

  expect(h.inserts.map((i) => i.table)).toEqual([
    'entityMetricDailyAgg_history_v2',
    'entityMetricDirty_v3',
  ]);
  expect(h.inserts[0].rows).toEqual([
    { entityType: 'Image', entityId: 5, metricType: 'Play', day: '2026-12-02', total: 3 },
    { entityType: 'Image', entityId: 5, metricType: 'Play', day: '2026-12-03', total: 1 },
    { entityType: 'Image', entityId: 9, metricType: 'Play', day: '2026-12-03', total: 2 },
  ]);
  expect(h.inserts[1].rows).toEqual([
    { entityType: 'Image', entityId: 5, metricType: 'Play' },
    { entityType: 'Image', entityId: 9, metricType: 'Play' },
  ]);
});

test('history is reconciled on a run that copies no new plays', async () => {
  const handler = await load();
  const h = harness({ stale: [{ entityId: 5, day: '2026-12-02', total: '3' }] });

  await handler.process(h.ctx as never);

  expect(h.inserts[0].table).toBe('entityMetricDailyAgg_history_v2');
});

test('a ClickHouse failure is logged, not thrown, so the shared consumer never redelivers it', async () => {
  const handler = await load();

  await expect(
    handler.process(harness({ failOn: 'window' }).ctx as never)
  ).resolves.toBeUndefined();
  await expect(
    handler.process(
      harness({ failOn: 'insert', stale: [{ entityId: 1, day: '2026-12-02', total: '1' }] })
        .ctx as never
    )
  ).resolves.toBeUndefined();
});

test('a metric cache failure still leaves the plays copied and the sealed days repaired', async () => {
  const handler = await load();
  const ts = Date.parse('2026-12-14T10:00:05Z') / 1000;
  const h = harness({
    failOn: 'cache',
    plays: [{ entityId: 5, userId: 77, ts }],
    stale: [{ entityId: 1, day: '2026-12-02', total: '1' }],
  });

  await handler.process(h.ctx as never);

  expect(h.inserts.map((i) => i.table)).toEqual([
    'entityMetricEvents_month',
    'entityMetricDailyAgg_history_v2',
    'entityMetricDirty_v3',
  ]);
});

test('the handler answers the sync-song-plays manual event', async () => {
  const { getManualHandlers } = await import('@/handlers/manual/index');
  const { syncSongPlays } = await import('@/handlers/manual/sync-song-plays');
  expect(getManualHandlers('sync-song-plays')).toContain(syncSongPlays);
});
