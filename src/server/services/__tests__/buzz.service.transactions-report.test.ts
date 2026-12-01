import { execFileSync } from 'node:child_process';
import { TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Buzz dashboard chart must not draw cash-outs.
 *
 * A cash-out is a debit like any other, so it landed in the same `spent` series as a generation:
 * at creator volume one bar was thousands of times the next and every other bar rendered under a
 * pixel. Measured across the 89 creators who cashed out in a 30-day window, tallest bar over median
 * day falls 39.5x -> 4.1x once `bank` and `withdrawal` are out.
 *
 * Two types reach a creator's chart, on opposite sides: `bank` debits yellow/green (the Spent bar,
 * 2,174 rows / 180d, max 10,477,563) and `extract` credits them back out of the program bank (the
 * GAINED bar, 79 rows / 180d, max 500,000). `withdrawal` credits account 0 rather than a creator and
 * reaches neither today; it debited yellow until 2025-02-27 and is kept for that.
 */

import type * as ClickhouseClient from '~/server/clickhouse/client';
import type * as BuzzClient from '@civitai/buzz';

const { $query, getUserTransactionsReport, state } = vi.hoisted(() => ({
  $query: vi.fn(),
  getUserTransactionsReport: vi.fn(),
  // The `!clickhouse` branch is unreachable behind a mock that always supplies a client, so the export
  // is a getter and the tests decide per case whether ClickHouse is configured at all.
  state: { clickhouseConfigured: true },
}));

// Spread the real package and override only the client factory, so this file is not coupled to every
// export buzz.service happens to import from it.
vi.mock('@civitai/buzz', async (importOriginal) => ({
  ...(await importOriginal<typeof BuzzClient>()),
  createBuzzClient: () => ({ getUserTransactionsReport }),
}));

// Spread the real module and override only the client. It re-exports the package surface plus the
// app Tracker, and a hand-listed mock would couple this file to all of it.
vi.mock('~/server/clickhouse/client', async (importOriginal) => ({
  ...(await importOriginal<typeof ClickhouseClient>()),
  get clickhouse() {
    return state.clickhouseConfigured ? { $query } : undefined;
  },
}));

import { getTransactionsReport } from '~/server/services/buzz.service';

const USER = 990100030;

// Fixed so the bucket sequence is a known length rather than whatever day the suite runs on.
const NOW = new Date('2026-08-31T18:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  state.clickhouseConfigured = true;
  $query.mockReset();
  $query.mockResolvedValue([]);
  getUserTransactionsReport.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

const sqlOf = () => String($query.mock.calls[0][0]);

// The two halves of the UNION, separated so an assertion can name which branch it is about.
const branches = (sql: string) => {
  const [gained, spent] = sql.split('UNION ALL');
  return { gained, spent };
};

describe('getTransactionsReport', () => {
  // 🔴 BOTH branches, deliberately, and the gained one is not redundant: `extract` credits yellow or
  // green out of the creator program bank, so a cash-out returning reaches the chart through GAINED
  // and no other filter would remove it. The first version of this fix guarded only the spend branch
  // and its worked example was July 2024, when a cash-out still debited yellow — the control passed
  // over a live case it could not see. If you are here to drop the gained-branch filter, check
  // `extract`'s direction in production first.
  it('excludes cash-out plumbing from the spent series', async () => {
    await getTransactionsReport({ userId: USER, window: 'day', accountType: 'yellow' });

    // The whole predicate, operator included: an assertion on the type names alone passes just as
    // well against `type IN (...)`, which would draw ONLY cash-outs.
    //
    // Each excluded type carries every spelling the column can hold, not just its name. All three
    // here are stored by name, so the extra arms match nothing and the chart is unchanged. They are
    // emitted unconditionally because the builder does not branch, which keeps one rule in one
    // place; see `clickhouseTransactionTypeExclusionPredicate`.
    expect(branches(sqlOf()).spent).toContain(
      "AND type NOT IN ('bank','23','unknown_23','withdrawal','17','unknown_17','extract','24','unknown_24')"
    );
  });

  it('excludes cash-out plumbing from the gained series too', async () => {
    await getTransactionsReport({ userId: USER, window: 'day', accountType: 'yellow' });

    expect(branches(sqlOf()).gained).toContain(
      "AND type NOT IN ('bank','23','unknown_23','withdrawal','17','unknown_17','extract','24','unknown_24')"
    );
  });

  it('scopes both branches to the requested account and account type', async () => {
    await getTransactionsReport({ userId: USER, window: 'day', accountType: 'green' });

    const { gained, spent } = branches(sqlOf());
    expect(gained).toContain(`toAccountId = ${USER}`);
    expect(gained).toContain("toAccountType = 'green'");
    expect(spent).toContain(`fromAccountId = ${USER}`);
    expect(spent).toContain("fromAccountType = 'green'");
  });

  it('emits every bucket in the window, including the ones with no rows', async () => {
    // Two real days out of the eight the `day` window covers (7 days back through today).
    $query.mockResolvedValue([
      { bucket: '2026-08-26', gained: '2115', spent: '1075' },
      { bucket: '2026-08-31', gained: '1977', spent: '0' },
    ]);

    const report = await getTransactionsReport({
      userId: USER,
      window: 'day',
      accountType: 'yellow',
    });

    expect(report).toHaveLength(8);
    expect(report.map((bucket) => bucket.date.slice(0, 10))).toEqual([
      '2026-08-24',
      '2026-08-25',
      '2026-08-26',
      '2026-08-27',
      '2026-08-28',
      '2026-08-29',
      '2026-08-30',
      '2026-08-31',
    ]);
    // The two populated days land on their own buckets, not on the first or on a neighbour.
    expect(report[2].accounts[0]).toEqual({ accountType: 'yellow', gained: 2115, spent: 1075 });
    expect(report[7].accounts[0]).toEqual({ accountType: 'yellow', gained: 1977, spent: 0 });
    // And the quiet days are present and flat rather than missing.
    expect(report[3].accounts[0]).toEqual({ accountType: 'yellow', gained: 0, spent: 0 });
  });

  it('returns a flat chart, not an empty one, for an account with no activity', async () => {
    $query.mockResolvedValue([]);

    const report = await getTransactionsReport({
      userId: USER,
      window: 'day',
      accountType: 'yellow',
    });

    expect(report).toHaveLength(8);
    expect(report.every((bucket) => bucket.accounts[0].gained === 0)).toBe(true);
    expect(report.every((bucket) => bucket.accounts[0].spent === 0)).toBe(true);
  });

  // The chart keys each dataset by a `MMM-DD` label, so two buckets that format alike overwrite each
  // other. A year-back start spans thirteen months and both ends render as `Aug-01`.
  it('emits twelve month buckets, not thirteen', async () => {
    const report = await getTransactionsReport({
      userId: USER,
      window: 'month',
      accountType: 'yellow',
    });

    expect(report).toHaveLength(12);
    expect(report[0].date.slice(0, 7)).toBe('2025-09');
    expect(report[11].date.slice(0, 7)).toBe('2026-08');
    // The label the chart actually keys on has to be unique across the window.
    const labels = report.map((bucket) => bucket.date.slice(5, 10));
    expect(new Set(labels).size).toBe(labels.length);
  });

  // The other way ClickHouse can be unavailable, and the one a permanently-present mock hides. Without
  // this, inverting the guard to `if (clickhouse) return fallback()` passes every other test in the
  // file and only shows up where CLICKHOUSE_* is unset — as a TypeError reaching the client raw,
  // because the handler is synchronous and cannot catch it.
  it('falls back to the buzz service when ClickHouse is not configured', async () => {
    state.clickhouseConfigured = false;
    getUserTransactionsReport.mockResolvedValue([]);

    const report = await getTransactionsReport({
      userId: USER,
      window: 'day',
      accountType: 'yellow',
    });

    expect(getUserTransactionsReport).toHaveBeenCalledOnce();
    expect($query).not.toHaveBeenCalled();
    expect(report).toEqual([]);
  });

  it('falls back to the buzz service when the ClickHouse query fails', async () => {
    $query.mockRejectedValue(new Error('clickhouse is down'));
    getUserTransactionsReport.mockResolvedValue([
      {
        date: '2026-08-31T00:00:00',
        start: '2026-08-31T00:00:00',
        end: '2026-09-01T00:00:00',
        accounts: [{ accountType: 'User', spent: 10, gained: 20 }],
      },
    ]);

    const report = await getTransactionsReport({
      userId: USER,
      window: 'day',
      accountType: 'yellow',
    });

    // Degrades to the chart's previous behaviour — which draws the cash-out — rather than to an empty
    // result, which the client renders as "no data on the provided timeframe" over real activity.
    expect(getUserTransactionsReport).toHaveBeenCalledOnce();
    expect(report).toHaveLength(1);
    // Both fields the chart keys on, not just the value: it looks the bucket up by a formatted `date`
    // and picks the account by `accountType`, so a fallback returning either in an unexpected shape
    // draws every bar at zero while an assertion on `gained` alone stays green.
    expect(report[0].date).toBe('2026-08-31T00:00:00');
    expect(report[0].accounts[0]).toEqual({ accountType: 'yellow', spent: 10, gained: 20 });
  });

  it('maps a non-yellow account type through the fallback', async () => {
    $query.mockRejectedValue(new Error('clickhouse is down'));
    getUserTransactionsReport.mockResolvedValue([
      {
        date: '2026-08-31T00:00:00',
        start: '2026-08-31T00:00:00',
        end: '2026-09-01T00:00:00',
        accounts: [{ accountType: 'Green', spent: 0, gained: 5 }],
      },
    ]);

    const report = await getTransactionsReport({
      userId: USER,
      window: 'day',
      accountType: 'green',
    });

    expect(report[0].accounts[0].accountType).toBe('green');
  });

  it('passes a mapped buzz-service error through unchanged', async () => {
    $query.mockRejectedValue(new Error('clickhouse is down'));
    // What `mapError` produces for a 404. Re-wrapping it would relabel a client fault as a 500 and
    // bury the BuzzApiError a level below where `getBuzzApiStatus` reads it.
    const mapped = new TRPCError({
      code: 'NOT_FOUND',
      message: 'Not found',
      cause: 'buzz-api-error',
    });
    getUserTransactionsReport.mockRejectedValue(mapped);

    await expect(
      getTransactionsReport({ userId: USER, window: 'day', accountType: 'yellow' })
    ).rejects.toBe(mapped);
  });

  it('surfaces a handled error when the fallback fails too', async () => {
    $query.mockRejectedValue(new Error('clickhouse is down'));
    getUserTransactionsReport.mockRejectedValue(new Error('buzz service is down'));

    await expect(
      getTransactionsReport({ userId: USER, window: 'day', accountType: 'yellow' })
    ).rejects.toThrow('Could not load the Buzz report right now. Please try again shortly.');
  });

  it('buckets weeks on Monday, matching ClickHouse toMonday', async () => {
    // 2026-08-31 is a Monday; the `week` window reaches back five whole weeks.
    $query.mockResolvedValue([{ bucket: '2026-08-31', gained: '500', spent: '0' }]);

    const report = await getTransactionsReport({
      userId: USER,
      window: 'week',
      accountType: 'yellow',
    });

    expect(sqlOf()).toContain('toMonday(booked)');
    // Six: the widest the old calendar `subtract(1, 'month')` reached. That varied 5 or 6 with the
    // weekday and the month's length, so this pins a number rather than inheriting one that moves.
    // Nothing else covers the week window's length, and it changed once already unnoticed.
    expect(report).toHaveLength(6);
    expect(report[0].date.slice(0, 10)).toBe('2026-07-27');
    const last = report[report.length - 1];
    expect(last.date.slice(0, 10)).toBe('2026-08-31');
    expect(last.accounts[0].gained).toBe(500);
    // Every bucket boundary is a Monday, so a locale-Sunday sequence would fail here rather than
    // silently keying off by a day and reporting every bucket as zero.
    expect(report.every((bucket) => new Date(`${bucket.date}Z`).getUTCDay() === 1)).toBe(true);
  });
});

// ── A workflow's refund is netted against its charge ─────────────────────────
// Every model step of an App Assistant run is its own workflow: a Generation charge naming
// details.workflowId, then a Refund of the unused part naming the same workflow. Counting the refund as
// "gained" and the charge as "spent" inflated both series by the refund.

// The exact predicate the netting turns on, mirrored from `refundKey` in buzz-transaction-display.ts.
const WORKFLOW_ID =
  "if(JSONType(details, 'workflowId') = 'String', JSONExtractString(details, 'workflowId'), '')";
const WORKFLOW_REFUND = `(type IN ('refund','7','unknown_7') AND amount > 0 AND ${WORKFLOW_ID} != '')`;

describe('getTransactionsReport workflow refund netting (SQL)', () => {
  it('keeps workflow refunds out of the gained series', async () => {
    await getTransactionsReport({ userId: USER, window: 'day', accountType: 'yellow' });

    expect(branches(sqlOf()).gained).toContain(`AND NOT ${WORKFLOW_REFUND}`);
  });

  it('books workflow refunds as negative spend, in the bucket of the workflow debit', async () => {
    await getTransactionsReport({ userId: USER, window: 'day', accountType: 'yellow' });

    const sql = sqlOf();
    expect(sql).toContain(
      `SELECT date, 0 AS gained, -toInt64(amount) AS spent, ${WORKFLOW_ID} AS workflowId,`
    );
    expect(sql).toContain(`AND ${WORKFLOW_REFUND}`);
    // Booked on the workflow's earliest debit; only a workflow with no debit in the window falls
    // back to the refund's own date. Every other row keeps its own date.
    expect(sql).toContain(
      'if(refund = 1 AND countIf(refund = 0) OVER (PARTITION BY workflowId) > 0,\n' +
        '            minIf(date, refund = 0) OVER (PARTITION BY workflowId), date) AS booked'
    );
    expect(sql).toContain('SELECT toDate(booked) AS bucket, gained, spent');
  });
});

// Runs the report query in a real ClickHouse (clickhouse local), so the totals below are what the SQL
// computes, not what it looks like. Needs CLICKHOUSE_LOCAL_BIN (a `clickhouse` binary); CI does not set
// it, so CI skips this block and relies on the SQL assertions above.
const CLICKHOUSE_BIN = process.env.CLICKHOUSE_LOCAL_BIN;

type LedgerRow = {
  at: string;
  type: string;
  amount: number;
  from?: [number, string];
  to?: [number, string];
  details?: string;
};

const wf = (id: unknown) => JSON.stringify({ workflowId: id });
const debit = (at: string, type: string, amount: number, details = '') => ({
  at,
  type,
  amount,
  from: [USER, 'yellow'] as [number, string],
  details,
});
const credit = (
  at: string,
  type: string,
  amount: number,
  details = '',
  to = USER,
  toType = 'yellow'
) => ({
  at,
  type,
  amount,
  to: [to, toType] as [number, string],
  details,
});

// Amounts are pairwise distinct so a mutant netting the wrong row moves a total these pin.
const LEDGER: LedgerRow[] = [
  // Aug 26: one workflow charged 37 and refunded 29, an unrelated refund of 13 (no workflow) and an
  // unrelated charge of 11 (no workflow).
  debit('2026-08-26 10:00:03', 'generation', 37, wf('wf-alpha')),
  credit('2026-08-26 10:00:47', 'refund', 29, wf('wf-alpha')),
  credit('2026-08-26 11:00:00', 'refund', 13, '{}'),
  debit('2026-08-26 12:00:00', 'generation', 11),
  // Aug 27/28: charged 53 just before midnight, refunded 41 just after. The refund belongs to Aug 27.
  debit('2026-08-27 23:59:50', 'generation', 53, wf('wf-bravo')),
  credit('2026-08-28 00:00:20', 'refund', 41, wf('wf-bravo')),
  // Aug 29: a refund of 17 whose charge is before the window: nothing to net against in it.
  credit('2026-08-29 09:00:00', 'refund', 17, wf('wf-omega')),
  // Aug 30: a numeric or boolean workflowId is not a workflow id to the row pairing, so these stay
  // gains of 23 and 7. (JSONExtractString alone reads them as '123' and 'true'.)
  credit('2026-08-30 08:00:00', 'refund', 23, wf(123)),
  credit('2026-08-30 09:00:00', 'refund', 7, wf(true)),
  // Not this chart: the same workflow refunded to blue, and to another user.
  credit('2026-08-26 10:00:48', 'refund', 31, wf('wf-alpha'), USER, 'blue'),
  credit('2026-08-26 10:00:49', 'refund', 43, wf('wf-alpha'), USER + 1, 'yellow'),
];

function runInClickhouse(sql: string, amountType: string) {
  const table = `CREATE TABLE buzzTransactions (
    date DateTime, type String, amount ${amountType}, fromAccountId Int64, fromAccountType String,
    toAccountId Int64, toAccountType String, details String
  ) ENGINE = MergeTree ORDER BY date`;
  const values = LEDGER.map(
    ({ at, type, amount, from = [0, 'yellow'], to = [0, 'yellow'], details = '' }) =>
      `('${at}', '${type}', ${amount}, ${from[0]}, '${from[1]}', ${to[0]}, '${to[1]}', '${details}')`
  ).join(',');
  const out = execFileSync(
    CLICKHOUSE_BIN!,
    [
      'local',
      '--query',
      `${table}; INSERT INTO buzzTransactions VALUES ${values}; ${sql} FORMAT JSONEachRow`,
    ],
    { encoding: 'utf8' }
  );
  return out
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe.skipIf(!CLICKHOUSE_BIN)(
  'getTransactionsReport workflow refund netting (ClickHouse)',
  () => {
    // Both signednesses the amount column could have: a negated unsigned amount would wrap.
    it.each(['UInt64', 'Int64'])(
      'nets each workflow refund against its charge (%s amount)',
      async (amountType) => {
        $query.mockImplementation(async (sql: string) => runInClickhouse(sql, amountType));

        const report = await getTransactionsReport({
          userId: USER,
          window: 'day',
          accountType: 'yellow',
        });

        const byDay = Object.fromEntries(
          report.map((bucket) => [
            bucket.date.slice(0, 10),
            [bucket.accounts[0].gained, bucket.accounts[0].spent],
          ])
        );
        expect(byDay).toEqual({
          '2026-08-24': [0, 0],
          '2026-08-25': [0, 0],
          // gained: the unrelated refund only. spent: 37 - 29 + 11.
          '2026-08-26': [13, 19],
          // 53 - 41, booked on the charge's day.
          '2026-08-27': [0, 12],
          '2026-08-28': [0, 0],
          '2026-08-29': [0, -17],
          '2026-08-30': [30, 0],
          '2026-08-31': [0, 0],
        });
      }
    );
  }
);
