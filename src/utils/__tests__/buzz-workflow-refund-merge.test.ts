import { describe, expect, it } from 'vitest';
import { TransactionType } from '~/shared/constants/buzz.constants';
import {
  formatSignedAmount,
  getTransactionBadgeLabel,
  getTransactionDescription,
  createWorkflowRefundMerger,
  netReportBucket,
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

// ── The merger's bounds: linear time, a cap on what it holds, and no row lost ─────────────────
describe('createWorkflowRefundMerger bounds', () => {
  type Leg = {
    id: number;
    type: TransactionType;
    date: Date;
    amount: number;
    fromAccountId: number;
    toAccountId: number;
    fromAccountType: string;
    toAccountType: string;
    details: Record<string, unknown> | null;
    workflowRefund?: unknown;
  };
  const BASE = Date.parse('2026-10-30T00:00:00Z');
  let nextId = 0;
  const leg = (
    kind: 'charge' | 'refund',
    workflowId: string | null,
    amount: number,
    atMs: number
  ) => ({
    id: nextId++,
    type: kind === 'charge' ? TransactionType.Generation : TransactionType.Refund,
    date: new Date(BASE + atMs),
    amount: kind === 'charge' ? -amount : amount,
    fromAccountId: kind === 'charge' ? ME : 0,
    toAccountId: kind === 'charge' ? 0 : ME,
    fromAccountType: 'yellow',
    toAccountType: 'yellow',
    details: workflowId ? { workflowId } : null,
  });
  // Newest first, as the export walks; ties broken by id so the order is total.
  const newestFirst = (legs: Leg[]) =>
    legs.sort((a, b) => b.date.getTime() - a.date.getTime() || b.id - a.id);

  /**
   * Each workflow k is charged at 2k s and refunded at 2k+3 s, so workflow k+1 is charged before k is
   * refunded. Charge 1000+5k, refund 10+3k: every amount and every net is distinct.
   */
  function chain(pairs: number) {
    const legs: Leg[] = [];
    for (let k = 0; k < pairs; k++) {
      legs.push(leg('charge', `wf-${k}`, 1000 + 5 * k, 2000 * k));
      legs.push(leg('refund', `wf-${k}`, 10 + 3 * k, 2000 * k + 3000));
    }
    return newestFirst(legs);
  }
  // How many input rows an output stands for: a folded row is its charge and its refund.
  const represented = (rows: Leg[]) =>
    rows.reduce((total, row) => total + (row.workflowRefund ? 2 : 1), 0);

  it('pushes a 50,000-pair chain of overlapping workflows in bounded time, emitting rows', () => {
    const legs = chain(50_000);
    const merger = createWorkflowRefundMerger<Leg>();
    const started = performance.now();
    const emitted = merger.push(legs);
    const elapsed = performance.now() - started;

    // The chain leaves no cut that splits no pair, so only the cap lets anything out.
    expect(emitted.length).toBeGreaterThan(0);
    // Generous for a loaded CI box.
    expect(elapsed).toBeLessThan(2_000);
    const rest = merger.flush();
    expect(conservationViolations(legs, [...emitted, ...rest])).toEqual([]);
  });

  it('emits past the cap rather than hold more than it', () => {
    // Five chained pairs, newest first: r4 r3 c4 r2 c3 r1 c2 r0 c1 c0. No cut splits no pair, so with
    // a cap of 3 the first 7 rows leave now: c4, c3, c2 fold with their refunds, and r1 leaves
    // unfolded because its charge c1 is still held.
    const legs = chain(5);
    const merger = createWorkflowRefundMerger<Leg>(24 * 60 * 60 * 1000, 3);
    const emitted = merger.push(legs);
    expect(emitted.map((row) => [row.details?.workflowId, row.amount])).toEqual([
      ['wf-4', -1020 + 22],
      ['wf-3', -1015 + 19],
      ['wf-1', 13],
      ['wf-2', -1010 + 16],
    ]);
    expect(represented(emitted)).toBe(7);
    // The 3 held rows: c1 now has no refund to fold with; c0 folds with r0.
    const rest = merger.flush();
    expect(rest.map((row) => [row.details?.workflowId, row.amount])).toEqual([
      ['wf-1', -1005],
      ['wf-0', -1000 + 10],
    ]);
    expect(conservationViolations(legs, [...emitted, ...rest])).toEqual([]);
  });

  it('caps the hold-back by default', () => {
    // 60,000 chained rows: exactly the 10,000 above the cap leave on the first push.
    const emitted = createWorkflowRefundMerger<Leg>().push(chain(30_000));
    expect(represented(emitted)).toBe(10_000);
  });

  /**
   * Every input row leaves exactly once (a folded row stands for its charge and its refund), the
   * amounts are conserved, and rows leave in input order: each output row sits where its charge (or
   * itself) sat, so the ids it stands for appear in increasing input position.
   */
  function conservationViolations(input: Leg[], output: Leg[]) {
    const position = new Map(input.map((row, i) => [row.id, i]));
    const refundOf = new Map<number, number>();
    const byWorkflow = new Map<string, Leg[]>();
    for (const row of input) {
      const id = row.details?.workflowId as string | undefined;
      if (id) byWorkflow.set(id, [...(byWorkflow.get(id) ?? []), row]);
    }
    for (const legs of byWorkflow.values()) {
      const charge = legs.find((row) => row.amount < 0);
      const refund = legs.find((row) => row.amount > 0);
      if (charge && refund) refundOf.set(charge.id, refund.id);
    }

    const violations: string[] = [];
    const seen = new Map<number, number>();
    let last = -1;
    for (const row of output) {
      const ids = row.workflowRefund ? [row.id, refundOf.get(row.id)!] : [row.id];
      for (const id of ids) seen.set(id, (seen.get(id) ?? 0) + 1);
      const at = position.get(row.id);
      if (at === undefined) violations.push(`unknown row ${row.id}`);
      else if (at <= last) violations.push(`row ${row.id} out of order`);
      else last = at;
    }
    for (const row of input) {
      const count = seen.get(row.id) ?? 0;
      if (count !== 1) violations.push(`row ${row.id} left ${count} times`);
    }
    const sum = (rows: Leg[]) => rows.reduce((total, row) => total + row.amount, 0);
    if (sum(input) !== sum(output)) violations.push(`amount ${sum(input)} became ${sum(output)}`);
    return violations;
  }

  // Seeded, so a failure reproduces.
  function prng(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function randomLedger(random: () => number) {
    const legs: Leg[] = [];
    const n = 20 + Math.floor(random() * 200);
    for (let k = 0; k < n; k++) {
      const at = Math.floor(random() * 3_600_000);
      const roll = random();
      if (roll < 0.6) {
        legs.push(leg('charge', `r-${k}`, 1 + Math.floor(random() * 90), at));
        if (random() < 0.8)
          legs.push(
            leg(
              'refund',
              `r-${k}`,
              1 + Math.floor(random() * 90),
              at + Math.floor(random() * 600_000)
            )
          );
      } else if (roll < 0.8) {
        legs.push(leg('refund', `orphan-${k}`, 1 + Math.floor(random() * 90), at));
      } else {
        legs.push(leg('charge', null, 1 + Math.floor(random() * 90), at));
      }
    }
    return newestFirst(legs);
  }

  function runInRandomBatches(
    merger: ReturnType<typeof createWorkflowRefundMerger<Leg>>,
    legs: Leg[],
    random: () => number
  ) {
    const output: Leg[] = [];
    for (let i = 0; i < legs.length; ) {
      const size = 1 + Math.floor(random() * 40);
      output.push(...merger.push(legs.slice(i, i + size)));
      i += size;
    }
    return [...output, ...merger.flush()];
  }

  it('never drops, duplicates or reorders a row, over 300 random ledgers, batchings and bounds', () => {
    const random = prng(7919);
    for (let trial = 0; trial < 300; trial++) {
      const legs = randomLedger(random);
      const carryMs = Math.floor(random() * 900_000);
      const maxHeld = 1 + Math.floor(random() * 60);
      const output = runInRandomBatches(
        createWorkflowRefundMerger<Leg>(carryMs, maxHeld),
        legs,
        random
      );
      const violations = conservationViolations(legs, output);
      expect(violations, `trial ${trial} (carry ${carryMs}ms, cap ${maxHeld})`).toEqual([]);
    }
  });

  it('the conservation check catches a merger that loses or repeats a row (positive control)', () => {
    const random = prng(104729);
    const legs = randomLedger(random);
    const real = createWorkflowRefundMerger<Leg>(60_000, 10);
    const output = runInRandomBatches(real, legs, random);
    expect(conservationViolations(legs, output)).toEqual([]);
    // Drop one row, repeat one, and swap two: each must be reported.
    expect(conservationViolations(legs, output.slice(1))).not.toEqual([]);
    expect(conservationViolations(legs, [output[0], ...output])).not.toEqual([]);
    expect(conservationViolations(legs, [output[1], output[0], ...output.slice(2)])).not.toEqual(
      []
    );
  });
});

// The chart's bars from a bucket's raw sums. Every input pairwise distinct.
describe('netReportBucket', () => {
  it('nets workflow refunds against debits inside the bucket', () => {
    expect(netReportBucket({ other: 13, refunds: 29, debits: 48 })).toEqual({
      gained: 13,
      spent: 19,
    });
  });

  it("shows a refund larger than the bucket's debits as gained, never as negative spend", () => {
    expect(netReportBucket({ other: 7, refunds: 53, debits: 11 })).toEqual({
      gained: 49,
      spent: 0,
    });
    expect(netReportBucket({ other: 0, refunds: 41, debits: 0 })).toEqual({ gained: 41, spent: 0 });
  });

  it('nets exactly to zero when the refund equals the debits', () => {
    expect(netReportBucket({ other: 5, refunds: 37, debits: 37 })).toEqual({ gained: 5, spent: 0 });
  });

  it('draws an empty bucket flat', () => {
    expect(netReportBucket({ other: 0, refunds: 0, debits: 0 })).toEqual({ gained: 0, spent: 0 });
  });

  it('reads 64-bit sums sent as strings', () => {
    expect(netReportBucket({ other: '23', refunds: '17', debits: '61' })).toEqual({
      gained: 23,
      spent: 44,
    });
  });
});
