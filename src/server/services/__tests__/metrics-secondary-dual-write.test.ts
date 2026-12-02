import { beforeEach, describe, expect, it, vi } from 'vitest';

// The dual-write gate and the bounded secondary insert, with only process boundaries mocked.

const { secondaryInsert, isFlipt, logToAxiom, timeoutSignal, fetchTimeoutSignal } = vi.hoisted(
  () => {
    const timeoutSignal = new AbortController().signal;
    return {
      secondaryInsert: vi.fn<(args: unknown) => Promise<void>>(async () => undefined),
      isFlipt: vi.fn<(flag: string) => Promise<boolean>>(async () => true),
      logToAxiom: vi.fn(),
      timeoutSignal,
      fetchTimeoutSignal: vi.fn((_ms: number) => timeoutSignal),
    };
  }
);

vi.mock('~/server/clickhouse/metrics-writer-client', () => ({
  clickhouseMetricsWriter: { insert: secondaryInsert },
  clickhouseMetricsWriterDatabase: 'test_db_7',
}));
vi.mock('~/server/flipt/client', () => ({
  FLIPT_FEATURE_FLAGS: { METRICS_SECONDARY_DUAL_WRITE: 'metrics-secondary-dual-write' },
  isFlipt,
}));
vi.mock('~/server/logging/client', () => ({
  logToAxiom,
  safeError: (err: unknown) => String(err),
}));
vi.mock('~/server/utils/fetch-timeout', () => ({ fetchTimeoutSignal }));

const { getMetricsSecondaryWriter, insertMetricsSecondary, METRICS_SECONDARY_INSERT_TIMEOUT_MS } =
  await import('~/server/services/metrics-secondary-dual-write');

beforeEach(() => {
  vi.clearAllMocks();
  isFlipt.mockImplementation(async () => true);
  secondaryInsert.mockImplementation(async () => undefined);
});

describe('getMetricsSecondaryWriter', () => {
  it('returns the writer when the flag is on', async () => {
    const writer = await getMetricsSecondaryWriter();
    expect(writer?.database).toBe('test_db_7');
    expect(isFlipt).toHaveBeenCalledWith('metrics-secondary-dual-write');
  });

  it('returns null when the flag read throws, and so writes nothing', async () => {
    isFlipt.mockRejectedValueOnce(new Error('flipt unreachable'));
    expect(await getMetricsSecondaryWriter()).toBeNull();
    expect(secondaryInsert).not.toHaveBeenCalled();
  });
});

describe('insertMetricsSecondary', () => {
  it('bounds the insert with the timeout signal', async () => {
    const writer = (await getMetricsSecondaryWriter())!;
    await insertMetricsSecondary(writer, {
      table: 'metricExcludedUsers',
      values: [{ userId: 31 }],
      source: 'test',
    });
    expect(METRICS_SECONDARY_INSERT_TIMEOUT_MS).toBe(5_000);
    expect(fetchTimeoutSignal).toHaveBeenCalledWith(5_000);
    expect(secondaryInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        table: 'test_db_7.metricExcludedUsers',
        abort_signal: timeoutSignal,
      })
    );
  });

  it('never throws when the insert is aborted, and logs the table and row count', async () => {
    secondaryInsert.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    const writer = (await getMetricsSecondaryWriter())!;
    await expect(
      insertMetricsSecondary(writer, {
        table: 'entityMetricEvents_month',
        values: [{ a: 1 }, { a: 2 }, { a: 3 }],
        source: 'test',
      })
    ).resolves.toBe(false);
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'metrics-secondary-dual-write',
        payload: { table: 'entityMetricEvents_month', rows: 3, source: 'test' },
      })
    );
  });
});
