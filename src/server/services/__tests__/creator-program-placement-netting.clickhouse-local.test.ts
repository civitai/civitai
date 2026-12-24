import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  paidToUsersSql,
  receivedFromUsersSql,
  withBankedThisMonth,
} from '~/server/services/creator-program-bankable';
import { counterpartyPairsSql } from '~/server/services/creator-program-counterparty-review/detect';
import { loadEarnings } from '~/server/services/creator-program-prepayout-review/detect';
import {
  BANKABLE_CUTOVER,
  PLACEMENT_NETTING_START,
} from '~/shared/constants/creator-program.constants';
import { PLACEMENT_LEDGER_TEXT } from '~/shared/utils/placement';

// Runs the placement ledger queries in a real ClickHouse (clickhouse local). Needs
// CLICKHOUSE_LOCAL_BIN (a `clickhouse` binary). CI does not set it, so CI skips this file.
// CLICKHOUSE_LOCAL_ARGS adds flags, such as `--allow_experimental_analyzer=0` on 24.x.
const BIN = process.env.CLICKHOUSE_LOCAL_BIN;
const ARGS = (process.env.CLICKHOUSE_LOCAL_ARGS ?? '').split(' ').filter(Boolean);

const TABLES = `
CREATE DATABASE orchestration;
CREATE TABLE orchestration.jobs (
  jobId String, userId Int32, createdAt DateTime('UTC'), creatorsTip Float64
) ENGINE = MergeTree ORDER BY jobId;
CREATE TABLE buzzTransactions (
  transactionId String, date DateTime('UTC'), type LowCardinality(String), amount Int64,
  fromAccountId Int64, fromAccountType LowCardinality(String), toAccountId Int64,
  toAccountType LowCardinality(String), description String, details String,
  externalTransactionId String
) ENGINE = MergeTree ORDER BY (date, fromAccountId, toAccountId, transactionId)`;

const OWNER = 10;
const PLACER = 20;
const START = PLACEMENT_NETTING_START.getTime() / 1000;
const DAY = 24 * 60 * 60;
/** Past every row below, so a window ending here is closed. */
const CLOSED = new Date((START + 10 * DAY) * 1000);

type Row = {
  id: string;
  amount: number;
  to?: number;
  color?: string;
  text?: string;
  details?: object;
};
const placed = (heldAt: number, placerId = PLACER) => ({ placerId, heldAt });

const values = ({
  id,
  amount,
  to = OWNER,
  color = 'yellow',
  text = PLACEMENT_LEDGER_TEXT.sticker.toOwner,
  details = placed(START + DAY),
}: Row) =>
  `('${id}', toDateTime(${
    START + 2 * DAY
  }), 'fee', ${amount}, 0, '${color}', ${to}, '${color}', '${text}', '${JSON.stringify(
    details
  )}', '${id}')`;

function run<T>(rows: Row[], sql: string): T[] {
  // Newer versions keep tables between runs unless each has its own path.
  const path = mkdtempSync(join(tmpdir(), 'placement-netting-'));
  try {
    const query = `${TABLES}; INSERT INTO buzzTransactions VALUES ${rows
      .map(values)
      .join(', ')}; ${sql} FORMAT JSONEachRow`;
    return execFileSync(BIN as string, ['local', ...ARGS, '--path', path, '--query', query], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line, (_key, value) =>
            // Whether 64-bit integers are quoted depends on the version.
            typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
          ) as T
      );
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
}

const spent = (rows: Row[], { userId = PLACER, to }: { userId?: number; to?: Date } = {}) =>
  run<{ spent: number }>(rows, paidToUsersSql(userId, { from: BANKABLE_CUTOVER, to }))[0].spent;

describe.skipIf(!BIN)('placement payouts in ClickHouse', () => {
  it('counts a placement made from the start date and not one made just before it', () => {
    expect(spent([{ id: 'a', amount: 700, details: placed(START) }])).toBe(700);
    expect(spent([{ id: 'a', amount: 700, details: placed(START - 1) }])).toBe(0);
    expect(spent([{ id: 'a', amount: 700, details: placed(START - DAY) }])).toBe(0);
  });

  it('counts a kept decline fee, and not the part refunded to the placer', () => {
    const refund = {
      id: 'b',
      amount: 700,
      to: PLACER,
      text: PLACEMENT_LEDGER_TEXT.sticker.principalToPlacer,
    };
    const fee = { id: 'a', amount: 300, text: PLACEMENT_LEDGER_TEXT.sticker.feeToOwner };
    expect(spent([fee, refund])).toBe(300);
    expect(spent([refund])).toBe(0);
  });

  it('counts a payout recorded twice once in a closed window', () => {
    const row = { id: 'a', amount: 700 };
    expect(spent([row, row], { to: CLOSED })).toBe(700);
  });

  it('counts only the placer, and only Buzz the creator can bank', () => {
    const rows = [
      { id: 'a', amount: 700 },
      { id: 'b', amount: 50, color: 'blue' },
      { id: 'c', amount: 60, to: PLACER },
      { id: 'd', amount: 80, details: { entityType: 'Image', entityId: 1 } },
    ];
    expect(spent(rows)).toBe(700);
    expect(spent(rows, { userId: OWNER })).toBe(0);
  });

  it('leaves a placer who banked everything at zero, with the payment to be earned back', () => {
    const ledger = { snapshot: 0, earned: 5_000, consumed: 0 };
    const paid = spent([{ id: 'a', amount: 700 }]);
    expect(withBankedThisMonth({ ...ledger, spent: paid }, 5_000)).toMatchObject({
      remaining: 0,
      shortfall: 700,
    });
    expect(withBankedThisMonth({ ...ledger, spent: paid }, 0).remaining).toBe(4_300);
  });

  it('pairs two users by what each placed with the other, in both reviews', async () => {
    const rows = [
      { id: 'a', amount: 700 },
      { id: 'b', amount: 300, to: PLACER, details: placed(START + DAY, OWNER) },
    ];
    expect(
      run<{ payer: number; amount: number }>(rows, receivedFromUsersSql(`toAccountId = ${OWNER}`))
    ).toMatchObject([{ payer: PLACER, amount: 700 }]);

    const pairs = run<{ userId: number; received: number; sent: number }>(
      rows,
      counterpartyPairsSql({ since: BANKABLE_CUTOVER, min: 100 })
    ).sort((a, b) => a.userId - b.userId);
    expect(pairs).toMatchObject([
      { userId: OWNER, received: 700, sent: 300 },
      { userId: PLACER, received: 300, sent: 700 },
    ]);

    const { counterparties } = await loadEarnings(
      { $query: async <T extends object>(sql: string) => run<T>(rows, sql) },
      [OWNER, PLACER],
      new Date((START + 2 * DAY) * 1000).toISOString().slice(0, 7)
    );
    expect(counterparties.get(OWNER)).toEqual([{ userId: PLACER, received: 700, sent: 300 }]);
    expect(counterparties.get(PLACER)).toEqual([{ userId: OWNER, received: 300, sent: 700 }]);
  });
});
