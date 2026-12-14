import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type * as FliptClient from '~/server/flipt/client';

// The dual-write gate and the bounded secondary insert, with only process boundaries mocked.

const { secondaryInsert, isFlipt } = vi.hoisted(() => ({
  secondaryInsert: vi.fn<(args: unknown) => Promise<void>>(async () => undefined),
  isFlipt: vi.fn<(flag: string) => Promise<boolean>>(async () => true),
}));

vi.mock('~/server/clickhouse/metrics-writer-client', () => ({
  clickhouseMetricsWriter: { insert: secondaryInsert },
  clickhouseMetricsWriterDatabase: 'test_db_7',
}));
// The real FLIPT_FEATURE_FLAGS, so the literal flag key asserted below is checked against the enum
// the gate actually reads.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt,
  // The outbound-timeout off switch reads unset, so the real fetchTimeoutSignal keeps its deadline.
  isFliptSync: () => null,
}));

const { getMetricsSecondaryWriter, insertMetricsSecondary } = await import(
  '~/server/services/metrics-secondary-dual-write'
);

beforeEach(() => {
  vi.clearAllMocks();
  loggingMock.logToAxiom.mockClear();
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
  it('bounds the insert with a 5 s timeout signal', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const writer = (await getMetricsSecondaryWriter())!;
    await insertMetricsSecondary(writer, {
      table: 'metricExcludedUsers',
      values: [{ userId: 31 }],
      source: 'test',
    });
    expect(timeout).toHaveBeenCalledWith(5_000);
    expect(secondaryInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        table: 'test_db_7.metricExcludedUsers',
        abort_signal: timeout.mock.results[0].value,
      })
    );
    timeout.mockRestore();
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
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'metrics-secondary-dual-write',
        payload: { table: 'entityMetricEvents_month', rows: 3, source: 'test' },
      })
    );
  });
});
