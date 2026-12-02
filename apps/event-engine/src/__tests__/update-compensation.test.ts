import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

test('update-compensation writes to the configured metric events table', async () => {
  vi.stubEnv('CLICKHOUSE_METRIC_EVENTS_TABLE', 'entityMetricEvents_month');
  const { updateCompensation } = await import('@/handlers/manual/update-compensation');

  const queries: string[] = [];
  const insertTables: string[] = [];
  const ch = {
    query: async (sql: string) => {
      queries.push(sql);
      return [
        {
          entity: 'ModelVersion',
          entityId: 11,
          userId: 0,
          metricType: 'earnedAmount',
          metricValue: 5,
        },
      ];
    },
    insert: async (table: string) => {
      insertTables.push(table);
    },
  };
  const pg = { query: async () => [{ modelVersionId: 11, modelId: 7 }] };
  const actions = { incMetricCache: () => undefined };

  await updateCompensation.process({ data: { date: '2026-11-02' }, ch, pg, actions } as never);

  const insertSql = queries.find((q) => q.includes('INSERT INTO'));
  expect(insertSql).toMatch(/INSERT INTO entityMetricEvents_month\s/);
  expect(insertTables).toEqual(['entityMetricEvents_month']);
});

// ---- Teeing handler rows to the secondary store (METRICS_TEE_HANDLER_INSERTS) ----

const DAY = '2026-11-02';

// The primary write when not teeing: byte-for-byte what this handler issued before the tee
// existed. Pinned as a literal so any edit to the non-teeing path fails here.
const PRE_TEE_INSERT_SQL = `
      INSERT INTO entityMetricEvents_month
      (
        entityType,
        entityId,
        userId,
        metricType,
        metricValue,
        createdAt
      )
      
      SELECT
        'ModelVersion' as entity,
        modelVersionId as entityId,
        0 as userId,
        'earnedAmount' as metricType,
        floor(SUM(amount)) as metricValue,
        toDate('2026-11-02') as createdAt
      FROM orchestration.resourceCompensations
      WHERE date = '2026-11-02'
        -- Platform revenue, never the creator's: PLATFORM_REVENUE_SOURCES in @civitai/buzz (licensing-fee.ts).
        AND source != 'licenseFeeMarkup'
      GROUP BY modelVersionId;
    
    `;

// Two ModelVersions of one Model plus one of another, ids and values pairwise distinct.
const SELECT_ROWS = [
  {
    entity: 'ModelVersion',
    entityId: 11,
    userId: 0,
    metricType: 'earnedAmount',
    metricValue: 5,
    createdAt: DAY,
  },
  {
    entity: 'ModelVersion',
    entityId: 12,
    userId: 0,
    metricType: 'earnedAmount',
    metricValue: 7,
    createdAt: DAY,
  },
  {
    entity: 'ModelVersion',
    entityId: 13,
    userId: 0,
    metricType: 'earnedAmount',
    metricValue: 40,
    createdAt: DAY,
  },
];

function harness(opts: { tee?: (rows: unknown[]) => void; insertFails?: boolean } = {}) {
  const queries: string[] = [];
  const inserts: { table: string; rows: Record<string, unknown>[] }[] = [];
  const teed: Record<string, unknown>[][] = [];
  const cache: unknown[] = [];
  const ch = {
    query: async (sql: string) => {
      queries.push(sql);
      return SELECT_ROWS.map((r) => ({ ...r }));
    },
    insert: async (table: string, rows: Record<string, unknown>[]) => {
      if (opts.insertFails) throw new Error('primary insert failed');
      inserts.push({ table, rows });
    },
  };
  const pg = {
    query: async () => [
      { modelVersionId: 11, modelId: 7 },
      { modelVersionId: 12, modelId: 7 },
      { modelVersionId: 13, modelId: 9 },
    ],
  };
  const actions = { incMetricCache: (u: unknown) => void cache.push(u) };
  const ctx: Record<string, unknown> = { data: { date: DAY }, ch, pg, actions };
  if (opts.tee) {
    const tee = opts.tee;
    ctx.teeMetricRows = (rows: Record<string, unknown>[]) => {
      teed.push(rows);
      tee(rows);
    };
  }
  return { ctx, queries, inserts, teed, cache };
}

async function loadHandler() {
  vi.stubEnv('CLICKHOUSE_METRIC_EVENTS_TABLE', 'entityMetricEvents_month');
  return (await import('@/handlers/manual/update-compensation')).updateCompensation;
}

test('without the tee, the primary write is the unchanged INSERT ... SELECT', async () => {
  const handler = await loadHandler();
  const h = harness();

  await handler.process(h.ctx as never);

  expect(h.queries).toHaveLength(2);
  expect(h.queries[0]).toBe(PRE_TEE_INSERT_SQL);
  expect(h.queries[1]).not.toContain('INSERT');
  // Only the Model rows go through ch.insert; the ModelVersion rows went in via the SQL above.
  expect(h.inserts).toHaveLength(1);
  expect(h.inserts[0].rows.map((r) => r.entityType)).toEqual(['Model', 'Model']);
  expect(h.teed).toEqual([]);
  expect(h.cache[0]).toEqual(SELECT_ROWS);
});

test('with the tee, the primary and the secondary get the very same rows', async () => {
  const handler = await loadHandler();
  const h = harness({ tee: () => undefined });

  await handler.process(h.ctx as never);

  // One SELECT, no INSERT ... SELECT.
  expect(h.queries).toHaveLength(1);
  expect(h.queries[0]).not.toContain('INSERT');

  expect(h.inserts.map((i) => i.table)).toEqual([
    'entityMetricEvents_month',
    'entityMetricEvents_month',
  ]);
  expect(h.teed).toHaveLength(2);
  // Same array objects, so every field (createdAt included) is identical on both sides.
  expect(h.teed[0]).toBe(h.inserts[0].rows);
  expect(h.teed[1]).toBe(h.inserts[1].rows);

  const midnight = Date.UTC(2026, 10, 2);
  expect(h.inserts[0].rows).toEqual([
    {
      entityType: 'ModelVersion',
      entityId: 11,
      userId: 0,
      metricType: 'earnedAmount',
      metricValue: 5,
      createdAt: new Date(midnight),
    },
    {
      entityType: 'ModelVersion',
      entityId: 12,
      userId: 0,
      metricType: 'earnedAmount',
      metricValue: 7,
      createdAt: new Date(midnight),
    },
    {
      entityType: 'ModelVersion',
      entityId: 13,
      userId: 0,
      metricType: 'earnedAmount',
      metricValue: 40,
      createdAt: new Date(midnight),
    },
  ]);
  for (const r of h.inserts[0].rows) expect(r).not.toHaveProperty('entity');

  const models = h.inserts[1].rows;
  expect(models.map((r) => [r.entityType, r.entityId, r.metricValue])).toEqual([
    ['Model', 7, 12],
    ['Model', 9, 40],
  ]);
  // One timestamp for every Model row of the event.
  expect(models[0].createdAt).toBeInstanceOf(Date);
  expect(models[1].createdAt).toBe(models[0].createdAt);

  // The cache gets the SELECT rows exactly as before teeing existed (still keyed `entity`), not
  // the mapped rows: a change here would change what the metric cache is incremented with.
  expect(h.cache[0]).toEqual(SELECT_ROWS);
});

test('a throwing tee does not fail the handler', async () => {
  const handler = await loadHandler();
  const h = harness({
    tee: () => {
      throw new Error('secondary down');
    },
  });

  await expect(handler.process(h.ctx as never)).resolves.toBeUndefined();
  expect(h.inserts).toHaveLength(2);
  expect(h.teed).toHaveLength(2);
  expect(h.cache).toHaveLength(2);
});

test('a failed primary insert is not teed', async () => {
  const handler = await loadHandler();
  const h = harness({ tee: () => undefined, insertFails: true });

  await expect(handler.process(h.ctx as never)).rejects.toThrow('primary insert failed');
  expect(h.teed).toEqual([]);
});

test('toMetricEventRow maps every column explicitly, numbers included', async () => {
  const { toMetricEventRow } = await import('@/handlers/manual/update-compensation');
  // ClickHouse quotes 64-bit integers in JSON, so numbers may arrive as strings.
  expect(
    toMetricEventRow({
      entity: 'ModelVersion',
      entityId: '31',
      userId: '0',
      metricType: 'earnedAmount',
      metricValue: '17',
      createdAt: '2026-03-04',
    })
  ).toEqual({
    entityType: 'ModelVersion',
    entityId: 31,
    userId: 0,
    metricType: 'earnedAmount',
    metricValue: 17,
    createdAt: new Date(Date.UTC(2026, 2, 4)),
  });
  expect(() =>
    toMetricEventRow({
      entity: 'ModelVersion',
      entityId: 31,
      userId: 0,
      metricType: 'earnedAmount',
      metricValue: 17,
      createdAt: 'not-a-date',
    })
  ).toThrow('unparseable date');
});
