import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  WATCH_LEDGER_MISSING_KEY,
  checkCreditedDepositsInLedger,
  type LedgerWatchDeps,
} from '~/server/services/nowpayments-ledger-watch';

const NOW = new Date('2026-11-29T13:00:00.000Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

type Row = { paymentId: bigint; userId: number; status: string; buzzCredited: number | null };
const row = (id: number, over: Partial<Row> = {}): Row => ({
  paymentId: BigInt(id),
  userId: id,
  status: 'finished',
  buzzCredited: 5000,
  ...over,
});

let ledger: Set<string>;
let payinHashes: Map<number, string>;
let failing: Set<number>;
let stored: unknown;

const findTransaction = vi.fn(async (externalId: string) => {
  const id = Number(externalId.replace(/\D/g, ''));
  if (failing.has(id)) throw new Error('buzz timeout');
  return ledger.has(externalId) ? { transactionId: externalId } : null;
});
let unknownToNp: Set<number>;
const getPaymentStatus = vi.fn(async (id: number) =>
  unknownToNp.has(id) ? null : { payin_hash: payinHashes.get(id) ?? null }
);
const kvSet = vi.fn(async (_key: string, value: unknown) => {
  stored = value;
});
const deps: LedgerWatchDeps = {
  findTransaction,
  getPaymentStatus,
  kv: { get: async () => stored, set: kvSet },
  now: () => NOW,
};

const seed = (inWindow: Row[], listedRows: Row[] = []) => {
  dbMock.dbRead.cryptoDeposit.findMany.mockImplementation((async (args: {
    where: { paymentId?: { in: bigint[] } };
  }) =>
    (args.where.paymentId
      ? listedRows.filter((r) => args.where.paymentId?.in.includes(r.paymentId))
      : inWindow
    ).map((r) => ({
      ...r,
      user: { username: `user${r.userId}` },
    }))) as never);
  dbMock.dbRead.cryptoDeposit.count.mockResolvedValue(inWindow.length as never);
};
const listIds = () => (stored as { id: number }[]).map((e) => e.id).sort((a, b) => a - b);

beforeEach(() => {
  vi.clearAllMocks();
  ledger = new Set();
  payinHashes = new Map();
  failing = new Set();
  unknownToNp = new Set();
  stored = [];
});

describe('checkCreditedDepositsInLedger', () => {
  it('reports a credited deposit with no crediting transaction, and lists it', async () => {
    seed([row(101)]);

    const report = await checkCreditedDepositsInLedger(deps);

    expect(report.missing).toEqual([
      {
        paymentId: '101',
        userId: 101,
        username: 'user101',
        status: 'finished',
        buzzCredited: 5000,
      },
    ]);
    expect(stored).toEqual([{ id: 101, since: NOW.toISOString() }]);
  });

  it('does not report a deposit whose np-deposit, np-goodwill or np-payin key is present', async () => {
    seed([row(201), row(202), row(203)]);
    ledger.add('np-deposit-201');
    ledger.add('np-goodwill-202');
    payinHashes.set(203, '0xABC');
    ledger.add('np-payin-0xabc');

    const report = await checkCreditedDepositsInLedger(deps);

    expect(report.missing).toEqual([]);
    expect(report.lookupFailed).toBe(0);
    expect(stored).toEqual([]);
  });

  it('counts a failed lookup as failed, never as missing, and keeps it listed', async () => {
    seed([row(301)]);
    failing.add(301);

    const report = await checkCreditedDepositsInLedger(deps);

    expect(report.missing).toEqual([]);
    expect(report).toMatchObject({ lookupFailed: 1, failedIds: ['301'] });
    expect(listIds()).toEqual([301]);
  });

  it('drops a listed id once its key appears, and one whose row is no longer credited', async () => {
    stored = [
      { id: 401, since: daysAgo(2) },
      { id: 402, since: daysAgo(2) },
    ];
    seed([], [row(401), row(402, { status: 'held', buzzCredited: null })]);
    ledger.add('np-deposit-401');

    const report = await checkCreditedDepositsInLedger(deps);

    expect(report.missing).toEqual([]);
    expect(stored).toEqual([]);
  });

  it('dedupes listed ids and expires entries 14 days old without looking them up', async () => {
    stored = [{ id: 501, since: daysAgo(3) }, 501, '501', { id: 502, since: daysAgo(15) }];
    seed([], [row(501), row(502)]);

    const report = await checkCreditedDepositsInLedger(deps);

    expect(report.missing.map((m) => m.paymentId)).toEqual(['501']);
    expect(stored).toEqual([{ id: 501, since: daysAgo(3) }]);
    expect(findTransaction.mock.calls.map(([k]) => k)).not.toContain('np-deposit-502');
  });

  it('never rewrites a list it could not read', async () => {
    stored = { not: 'a list' };
    seed([row(601)]);

    const report = await checkCreditedDepositsInLedger(deps);

    expect(report.missing.map((m) => m.paymentId)).toEqual(['601']);
    expect(kvSet).not.toHaveBeenCalled();
  });

  it('counts a payment NowPayments cannot find as a failed lookup, not a miss', async () => {
    seed([row(801)]);
    unknownToNp.add(801);

    const report = await checkCreditedDepositsInLedger(deps);

    expect(report).toMatchObject({ missing: [], lookupFailed: 1, failedIds: ['801'] });
  });

  it('counts window rows past the cap as not checked', async () => {
    seed([row(901)]);
    dbMock.dbRead.cryptoDeposit.count.mockResolvedValue(2001 as never);

    const report = await checkCreditedDepositsInLedger(deps);

    expect(report.notChecked).toBe(2000);
  });

  it('warns when its list cannot be read', async () => {
    stored = { not: 'a list' };
    seed([]);

    const report = await checkCreditedDepositsInLedger(deps);

    expect(report.warning).toMatch(/could not be read/);
  });

  it('only reads: writes nothing but its own list', async () => {
    seed([row(701), row(702)]);
    ledger.add('np-deposit-702');

    await checkCreditedDepositsInLedger(deps);

    expect(dbMock.dbWrite.cryptoDeposit.update).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.cryptoDeposit.updateMany).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.cryptoDeposit.upsert).not.toHaveBeenCalled();
    expect(kvSet.mock.calls.map(([key]) => key)).toEqual([WATCH_LEDGER_MISSING_KEY]);
  });
});
