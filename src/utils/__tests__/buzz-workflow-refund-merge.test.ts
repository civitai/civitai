import { describe, expect, it } from 'vitest';
import { TransactionType } from '~/shared/constants/buzz.constants';
import {
  formatSignedAmount,
  getTransactionBadgeLabel,
  getTransactionDescription,
  createWorkflowRefundMerger,
  mergeWorkflowRefunds,
  mergeWorkflowRefundsAcrossPages,
} from '~/utils/buzz-transaction-display';

// Every amount, account id, workflow id and timestamp below is pairwise distinct (and distinct from
// one another across kinds), so a mutant that pairs the wrong rows or sums the wrong amounts moves a
// value these assertions pin.
const ME = 9301;
const OTHER = 9417;

function charge(workflowId: string, amount: number, at: string, accountType = 'yellow') {
  return {
    type: TransactionType.Generation,
    date: new Date(at),
    amount: -amount,
    fromAccountId: ME,
    toAccountId: 0,
    fromAccountType: accountType,
    toAccountType: accountType,
    description: `charge ${workflowId}`,
    details: { workflowId },
    externalTransactionId: null as string | null,
  };
}

function refund(
  workflowId: string,
  amount: number,
  at: string,
  { accountId = ME, accountType = 'yellow' }: { accountId?: number; accountType?: string } = {}
) {
  return {
    type: TransactionType.Refund,
    date: new Date(at),
    amount,
    fromAccountId: 0,
    toAccountId: accountId,
    fromAccountType: accountType,
    toAccountType: accountType,
    description: `refund ${workflowId}`,
    details: { workflowId } as Record<string, unknown> | null,
    // The orchestration shape: the account TYPE, not the account id. Not used as an identity.
    externalTransactionId: `refund-${accountType === 'blue' ? 'Blue' : 'Yellow'}-${workflowId}`,
  };
}

const chargeAlpha = charge('wf-alpha', 37, '2026-10-30T10:00:03Z');
const refundAlpha = refund('wf-alpha', 29, '2026-10-30T10:00:47Z');
const chargeBravo = charge('wf-bravo', 53, '2026-10-30T10:01:05Z');
const refundBravo = refund('wf-bravo', 41, '2026-10-30T10:01:59Z');

describe('mergeWorkflowRefunds', () => {
  it('folds a refund into its generation charge: net amount, charge time, gross + refund kept', () => {
    // Newest first, as the page lists them: the refund lands after the charge.
    const merged = mergeWorkflowRefunds([refundAlpha, chargeAlpha]);

    expect(merged).toEqual([
      {
        ...chargeAlpha,
        amount: -8,
        workflowRefund: {
          grossAmount: -37,
          refundAmount: 29,
          refundDate: new Date('2026-10-30T10:00:47Z'),
        },
      },
    ]);
    expect(merged[0].date).toEqual(new Date('2026-10-30T10:00:03Z'));
  });

  it('renders an orphan refund exactly as today', () => {
    const rows = [refundAlpha];
    const merged = mergeWorkflowRefunds(rows);
    expect(merged).toEqual([refundAlpha]);
    expect(merged[0]).toBe(refundAlpha);
  });

  it('renders an orphan charge exactly as today', () => {
    const merged = mergeWorkflowRefunds([chargeAlpha]);
    expect(merged).toEqual([chargeAlpha]);
    expect(merged[0]).toBe(chargeAlpha);
  });

  it('does not pair a refund with a charge for a different workflow id', () => {
    const refundOmega = refund('wf-omega', 23, '2026-10-30T10:02:11Z');
    const merged = mergeWorkflowRefunds([refundOmega, chargeAlpha]);
    expect(merged).toEqual([refundOmega, chargeAlpha]);
  });

  it('pairs two interleaved workflows each with its own refund', () => {
    const merged = mergeWorkflowRefunds([refundBravo, refundAlpha, chargeBravo, chargeAlpha]);

    expect(merged.map((row) => [row.description, row.amount, row.workflowRefund])).toEqual([
      [
        'charge wf-bravo',
        -12,
        { grossAmount: -53, refundAmount: 41, refundDate: new Date('2026-10-30T10:01:59Z') },
      ],
      [
        'charge wf-alpha',
        -8,
        { grossAmount: -37, refundAmount: 29, refundDate: new Date('2026-10-30T10:00:47Z') },
      ],
    ]);
  });

  it('folds a pair whose charge and refund are on different pages', () => {
    // Newest first: the refund closes page one, its charge opens page two.
    const merged = mergeWorkflowRefundsAcrossPages([
      [refundAlpha, chargeBravo, refundBravo],
      [chargeAlpha],
    ]);

    expect(merged.map((row) => [row.description, row.amount])).toEqual([
      ['charge wf-bravo', -12],
      ['charge wf-alpha', -8],
    ]);
    expect(merged[1].workflowRefund).toEqual({
      grossAmount: -37,
      refundAmount: 29,
      refundDate: new Date('2026-10-30T10:00:47Z'),
    });
  });

  it('shows a refund on its own until the page holding its charge has loaded', () => {
    const merged = mergeWorkflowRefundsAcrossPages([[refundAlpha, chargeBravo, refundBravo]]);
    expect(merged.map((row) => [row.description, row.amount])).toEqual([
      ['refund wf-alpha', 29],
      ['charge wf-bravo', -12],
    ]);
    expect(merged[0]).toBe(refundAlpha);
  });

  it('never pairs across accounts', () => {
    const elsewhere = refund('wf-alpha', 19, '2026-10-30T10:03:13Z', { accountId: OTHER });
    expect(mergeWorkflowRefunds([elsewhere, chargeAlpha])).toEqual([elsewhere, chargeAlpha]);
  });

  it('never pairs across currency types', () => {
    const blue = refund('wf-alpha', 17, '2026-10-30T10:04:17Z', { accountType: 'blue' });
    expect(mergeWorkflowRefunds([blue, chargeAlpha])).toEqual([blue, chargeAlpha]);
  });

  it('leaves every row alone when a workflow has more than one refund or charge', () => {
    const second = refund('wf-alpha', 13, '2026-10-30T10:05:19Z');
    expect(mergeWorkflowRefunds([second, refundAlpha, chargeAlpha])).toEqual([
      second,
      refundAlpha,
      chargeAlpha,
    ]);
    const again = charge('wf-alpha', 61, '2026-10-30T09:59:31Z');
    expect(mergeWorkflowRefunds([refundAlpha, chargeAlpha, again])).toEqual([
      refundAlpha,
      chargeAlpha,
      again,
    ]);
  });

  it('takes the workflow from the refund details only, never from its external id', () => {
    const bare = { ...refundAlpha, details: null };
    expect(mergeWorkflowRefunds([bare, chargeAlpha])).toEqual([bare, chargeAlpha]);
  });

  it('nets a fully refunded workflow to zero', () => {
    const full = refund('wf-alpha', 37, '2026-10-30T10:06:23Z');
    const [merged] = mergeWorkflowRefunds([full, chargeAlpha]);
    expect(merged.amount).toBe(0);
    expect(merged.workflowRefund).toEqual({
      grossAmount: -37,
      refundAmount: 37,
      refundDate: new Date('2026-10-30T10:06:23Z'),
    });
  });

  it('only pairs a Refund with a Generation charge', () => {
    const fee = { ...chargeAlpha, type: TransactionType.AppAuthorFee };
    expect(mergeWorkflowRefunds([refundAlpha, fee])).toEqual([refundAlpha, fee]);
  });
});

describe('merged row label and amount', () => {
  it('keeps the plain type badge on a merged row', () => {
    const [merged] = mergeWorkflowRefunds([refundAlpha, chargeAlpha]);
    expect(getTransactionBadgeLabel(merged)).toBe('Generation');
    expect(getTransactionBadgeLabel(refundAlpha)).toBe('Refund');
  });

  it('signs credits and debits and shows a zero net without a sign', () => {
    expect(formatSignedAmount(43)).toBe('+43');
    expect(formatSignedAmount(-47)).toBe('-47');
    expect(formatSignedAmount(0)).toBe('0');
  });
});

describe('transaction description', () => {
  it('keeps "Content" inside a model name intact', () => {
    // parseBuzzTransactionDetails labels {workflowId} details 'User', which used to turn this into
    // "AI chat: A userWriter".
    const row = { type: TransactionType.Generation, description: 'AI chat: ContentWriter' };
    expect(getTransactionDescription(row, 'User')).toBe('AI chat: ContentWriter');
  });

  // Stored exactly as the reward producer writes them: base.reward.ts prefixes "Buzz Reward: " to the
  // reward's description (goodContent.reward.ts / collectedContent.reward.ts). Literals rather than
  // imports, because those modules pull in the db, redis and clickhouse clients.
  it.each([
    ['liked', 'Comment', 'A comment'],
    ['collected', 'Image', 'A image'],
  ])(
    'still names the entity on the stored "%s" reward description',
    (verb, label, expectedSubject) => {
      const row = {
        type: TransactionType.Reward,
        description: `Buzz Reward: Content that you posted was ${verb} by someone else`,
      };
      expect(getTransactionDescription(row, label)).toBe(
        `Buzz Reward: ${expectedSubject} that you posted was ${verb} by someone else`
      );
    }
  );

  it('shows the charge description on a merged row, not the refund one', () => {
    const chat = { ...chargeAlpha, description: 'AI chat: ContentWriter' };
    const chatRefund = { ...refundAlpha, description: 'Refund: AI chat: ContentWriter' };
    const [merged] = mergeWorkflowRefunds([chatRefund, chat]);
    expect(getTransactionDescription(merged, 'User')).toBe('AI chat: ContentWriter');
  });

  it('shows no description line on a merged row whose charge has none', () => {
    const bare = { ...chargeAlpha, description: '' };
    const [merged] = mergeWorkflowRefunds([refundAlpha, bare]);
    expect(merged.workflowRefund?.refundAmount).toBe(29);
    expect(getTransactionDescription(merged, 'User')).toBeUndefined();
  });

  it('leaves an unmerged row with no description blank, as today', () => {
    const row = { type: TransactionType.Generation, description: null };
    expect(getTransactionDescription(row, 'User')).toBeUndefined();
  });
});

// The CSV export walks newest-first batches it cannot hold at once. Amounts pairwise distinct: charge
// 37 / refund 29 for the split pair, an unrelated refund of 13 and an unrelated charge of 11.
describe('createWorkflowRefundMerger', () => {
  const HOUR = 60 * 60 * 1000;
  const unrelatedRefund = { ...refund('wf-none', 13, '2026-10-30T12:00:00Z'), details: null };
  const unrelatedCharge = { ...charge('wf-none', 11, '2026-10-30T08:00:00Z'), details: null };
  type Row = {
    type: TransactionType;
    date: Date;
    amount: number;
    fromAccountId: number;
    toAccountId: number;
    fromAccountType: string;
    toAccountType: string;
    description: string;
    details: Record<string, unknown> | null;
    externalTransactionId: string | null;
  };
  const run = (batches: Row[][], carryMs = HOUR) => {
    const merger = createWorkflowRefundMerger<Row>(carryMs);
    const out = batches.flatMap((batch) => merger.push(batch));
    return [...out, ...merger.flush()];
  };

  it('folds a pair whose refund ends one batch and whose charge starts the next', () => {
    const out = run([
      [unrelatedRefund, refundAlpha],
      [chargeAlpha, unrelatedCharge],
    ]);

    expect(out.map((row) => [row.description, row.amount])).toEqual([
      ['refund wf-none', 13],
      ['charge wf-alpha', -8],
      ['charge wf-none', -11],
    ]);
  });

  it('emits every row of a batch it does not need to hold, before the next batch arrives', () => {
    const merger = createWorkflowRefundMerger<Row>(HOUR);
    // 12:00 is two hours above the batch's oldest row (10:00:47), so it is final.
    expect(merger.push([unrelatedRefund, refundAlpha]).map((row) => row.amount)).toEqual([13]);
    expect(merger.push([chargeAlpha, unrelatedCharge]).map((row) => row.amount)).toEqual([-8]);
    expect(merger.flush().map((row) => row.amount)).toEqual([-11]);
  });

  it('never cuts a pair found inside one batch, holding its refund back with its charge', () => {
    // A 10s carry holds back only the charge (10:00:03, the oldest row). Its refund, 44s newer, is
    // in the same batch: cutting between them would drop the refund from this batch (it is absorbed)
    // and leave the charge to be emitted later at its gross -37.
    const out = run([[unrelatedRefund, refundAlpha, chargeAlpha], [unrelatedCharge]], 10_000);

    expect(out.map((row) => [row.description, row.amount])).toEqual([
      ['refund wf-none', 13],
      ['charge wf-alpha', -8],
      ['charge wf-none', -11],
    ]);
  });

  it('leaves a pair split across batches when its legs are further apart than the carry', () => {
    // The batch's oldest row is 10:00:30, so a 10s carry holds back only that row: the refund at
    // 10:00:47 is final before its charge (10:00:03) is seen.
    const between = { ...unrelatedRefund, date: new Date('2026-10-30T10:00:30Z') };
    const out = run([[refundAlpha, between], [chargeAlpha]], 10_000);

    expect(out.map((row) => [row.description, row.amount])).toEqual([
      ['refund wf-alpha', 29],
      ['refund wf-none', 13],
      ['charge wf-alpha', -37],
    ]);
  });

  it('returns nothing for an empty batch and an empty flush', () => {
    const merger = createWorkflowRefundMerger<Row>();
    expect(merger.push([])).toEqual([]);
    expect(merger.flush()).toEqual([]);
  });
});
