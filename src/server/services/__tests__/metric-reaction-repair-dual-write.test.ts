import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

// The reaction repair's copy of its compensating events into the secondary metrics store. Only
// process boundaries are mocked (Postgres, both ClickHouse clients, Flipt); the repair's own diff
// and the dual-write gate run for real.
//
// Fixture: image 10 has user 7's Like in Postgres but not in ClickHouse (a +1 addition), and user
// 8's Like in ClickHouse but not in Postgres (a -1 removal). Every id is distinct.

const { pgQuery, chQuery, primaryInsert, secondaryInsert, dual } = vi.hoisted(() => ({
  pgQuery: vi.fn(),
  chQuery: vi.fn(),
  primaryInsert: vi.fn<(args: unknown) => Promise<void>>(async () => undefined),
  secondaryInsert: vi.fn<(args: unknown) => Promise<void>>(async () => undefined),
  dual: { writerConfigured: false, dualFlagOn: false },
}));

vi.mock('~/server/db/pgDb', () => ({
  pgDbRead: { query: pgQuery },
  pgDbReadLong: {},
  pgDbWrite: {},
}));
vi.mock('~/server/clickhouse/client', () => ({
  clickhouse: { insert: primaryInsert, $query: chQuery },
}));
vi.mock('~/server/clickhouse/metrics-writer-client', () => ({
  get clickhouseMetricsWriter() {
    return dual.writerConfigured ? { insert: secondaryInsert } : undefined;
  },
  get clickhouseMetricsWriterDatabase() {
    return dual.writerConfigured ? 'test_db_7' : undefined;
  },
}));
vi.mock('~/server/flipt/client', () => ({
  FLIPT_FEATURE_FLAGS: {
    METRIC_REACTION_REPAIR: 'metric-reaction-repair',
    METRICS_SECONDARY_DUAL_WRITE: 'metrics-secondary-dual-write',
  },
  // The repair itself is armed in every case here; only the dual-write flag varies.
  isFlipt: vi.fn(async (flag: string) =>
    flag === 'metric-reaction-repair'
      ? true
      : flag === 'metrics-secondary-dual-write' && dual.dualFlagOn
  ),
}));

const { repairReactionMetrics, utcDateTimeToEpochSeconds } = await import(
  '~/server/services/metric-reaction-repair.service'
);

const EXPECTED_VALUES = [
  {
    entityType: 'Image',
    entityId: 10,
    userId: 7,
    metricType: 'Like',
    metricValue: 1,
    createdAt: '2026-02-03 04:05:06',
  },
  {
    entityType: 'Image',
    entityId: 10,
    userId: 8,
    metricType: 'Like',
    metricValue: -1,
    createdAt: '2026-05-06 07:08:09',
  },
];

// The same rows as the secondary gets them: createdAt as epoch seconds, the string read as UTC.
// 2026-02-03T04:05:06Z = 1770091506 and 2026-05-06T07:08:09Z = 1778051289 (checked with both
// `date -u -d @…` and Python's calendar.timegm).
const EXPECTED_SECONDARY_VALUES = [
  { ...EXPECTED_VALUES[0], createdAt: 1770091506 },
  { ...EXPECTED_VALUES[1], createdAt: 1778051289 },
];

beforeEach(() => {
  Object.assign(dual, { writerConfigured: false, dualFlagOn: false });
  primaryInsert.mockReset();
  primaryInsert.mockImplementation(async () => undefined);
  secondaryInsert.mockReset();
  secondaryInsert.mockImplementation(async () => undefined);
  loggingMock.logToAxiom.mockClear();
  pgQuery.mockReset();
  pgQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('pg_last_xact_replay_timestamp'))
      return { rows: [{ removalAt: '2026-05-06 07:08:09' }] };
    if (sql.includes('FROM "ImageReaction"'))
      return {
        rows: [{ imageId: 10, userId: 7, reaction: 'Like', createdAt: '2026-02-03 04:05:06' }],
      };
    if (sql.includes('FROM "Image"')) return { rows: [{ id: 10 }] };
    throw new Error(`unexpected pg query: ${sql}`);
  });
  chQuery.mockReset();
  chQuery.mockImplementation(async (parts: TemplateStringsArray) => {
    const sql = parts.join('?');
    if (sql.includes('metricExcludedUsers')) return [];
    if (sql.includes('entityMetricUserState_v3'))
      return [{ entityId: 10, userId: 8, metricType: 'Like' }];
    throw new Error(`unexpected clickhouse query: ${sql}`);
  });
});

describe('repairReactionMetrics — secondary metrics store dual write', () => {
  it.each([
    ['the flag is off', { writerConfigured: true, dualFlagOn: false }],
    ['the writer is not configured', { writerConfigured: false, dualFlagOn: true }],
  ])('%s: primary insert as before, nothing written to the secondary', async (_l, state) => {
    Object.assign(dual, state);
    const result = await repairReactionMetrics([10]);

    expect(result).toMatchObject({ additions: 1, removals: 1, inserted: true });
    expect(primaryInsert).toHaveBeenCalledTimes(1);
    expect(primaryInsert).toHaveBeenCalledWith({
      table: 'entityMetricEvents_month',
      values: EXPECTED_VALUES,
      format: 'JSONEachRow',
      clickhouse_settings: { max_memory_usage: '4000000000' },
    });
    expect(secondaryInsert).not.toHaveBeenCalled();
  });

  it('flag on: the secondary gets the same rows, after the primary insert', async () => {
    Object.assign(dual, { writerConfigured: true, dualFlagOn: true });
    const order: string[] = [];
    primaryInsert.mockImplementation(async () => void order.push('primary'));
    secondaryInsert.mockImplementation(async () => void order.push('secondary'));

    const result = await repairReactionMetrics([10]);

    expect(result).toMatchObject({ additions: 1, removals: 1, inserted: true });
    expect(order).toEqual(['primary', 'secondary']);
    // The primary write is exactly what it was before the dual write existed.
    expect(primaryInsert).toHaveBeenCalledWith({
      table: 'entityMetricEvents_month',
      values: EXPECTED_VALUES,
      format: 'JSONEachRow',
      clickhouse_settings: { max_memory_usage: '4000000000' },
    });
    expect(secondaryInsert).toHaveBeenCalledTimes(1);
    expect(secondaryInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        table: 'test_db_7.entityMetricEvents_month',
        values: EXPECTED_SECONDARY_VALUES,
        format: 'JSONEachRow',
        clickhouse_settings: { wait_for_async_insert: 1 },
      })
    );
  });

  it('flag on, dry run: neither store is written', async () => {
    Object.assign(dual, { writerConfigured: true, dualFlagOn: true });
    const result = await repairReactionMetrics([10], { dryRun: true });

    expect(result).toMatchObject({ additions: 1, removals: 1, inserted: false });
    expect(primaryInsert).not.toHaveBeenCalled();
    expect(secondaryInsert).not.toHaveBeenCalled();
  });

  it('a failing secondary insert is logged and does not fail the repair', async () => {
    Object.assign(dual, { writerConfigured: true, dualFlagOn: true });
    secondaryInsert.mockRejectedValueOnce(new Error('secondary down'));

    const result = await repairReactionMetrics([10]);

    expect(result).toMatchObject({ additions: 1, removals: 1, inserted: true });
    expect(primaryInsert).toHaveBeenCalledTimes(1);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'metrics-secondary-dual-write',
        payload: expect.objectContaining({ table: 'entityMetricEvents_month', rows: 2 }),
      })
    );
  });

  it('a failing primary insert is not copied to the secondary', async () => {
    Object.assign(dual, { writerConfigured: true, dualFlagOn: true });
    primaryInsert.mockRejectedValueOnce(new Error('primary down'));

    await expect(repairReactionMetrics([10])).rejects.toThrow('primary down');
    expect(secondaryInsert).not.toHaveBeenCalled();
  });
});

describe('utcDateTimeToEpochSeconds', () => {
  it('reads the zone-less string as UTC', () => {
    // 2026-11-30T13:05:07Z = 1796043907 (date -u -d @1796043907; calendar.timegm).
    expect(utcDateTimeToEpochSeconds('2026-11-30 13:05:07')).toBe(1796043907);
  });

  it('a string in another format gives NaN, which the secondary refuses, rather than throwing', () => {
    expect(utcDateTimeToEpochSeconds('not a date')).toBeNaN();
  });
});
