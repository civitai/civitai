import { beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';

/**
 * `processCompleteBuzzTransaction` is what the Paddle `transaction.completed` webhook calls to
 * credit a Buzz purchase. It receives Paddle's own transaction record, so the Buzz it credits, and
 * to whom, must come from that record's Buzz line item.
 *
 * The Buzz ledger is faked with its documented contract: an `externalTransactionId` it already
 * holds is answered with the existing transaction and moves nothing. The database is the shared
 * mock (no rewards-bonus event); membership multipliers are empty, so the credit is exactly the
 * line item's amount (every amount here is below the bulk-bonus thresholds).
 */

import type { TransactionNotification } from '@paddle/paddle-node-sdk';
import type * as BuzzClient from '@civitai/buzz';
import type * as Caches from '~/server/redis/caches';

const h = vi.hoisted(() => ({
  ledger: new Map<string, { amount: number; toAccountId: number }>(),
  createTransaction: vi.fn(),
  multipliersFetch: vi.fn(),
}));

vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof Caches>()),
  userMultipliersCache: { fetch: h.multipliersFetch, refresh: vi.fn() },
}));

vi.mock('@civitai/buzz', async (importOriginal) => ({
  ...(await importOriginal<typeof BuzzClient>()),
  createBuzzClient: () => ({
    createTransaction: (...args: unknown[]) => h.createTransaction(...args),
    // The bank (account 0) is always funded; only its existence is read.
    getAccount: async (id: number) => ({ id, balance: 0 }),
  }),
}));

import { processCompleteBuzzTransaction } from '~/server/services/paddle.service';

// Pairwise distinct, and distinct from the bank account (0) and the bulk-bonus thresholds.
const CAMEL_USER = 4101;
const SNAKE_USER = 5303;
const CAMEL_BUZZ = 12340;
const SNAKE_BUZZ = 7770;
const OTHER_BUZZ = 9090;

/** A Paddle `transaction.completed` payload with one Buzz line item carrying `customData`. */
function paddleTransaction(id: string, customData: Record<string, unknown>) {
  return {
    id,
    status: 'completed',
    customerId: 'ctm_test',
    details: { totals: { total: '1234' } },
    items: [
      {
        quantity: 1,
        price: {
          unitPrice: { amount: '1234', currencyCode: 'USD' },
          customData: { type: 'buzzPurchase', ...customData },
        },
      },
    ],
  } as unknown as TransactionNotification;
}

/** What the ledger holds: one entry per distinct externalTransactionId. */
const credited = () => [...h.ledger.values()];
const ledgerKeys = () => h.createTransaction.mock.calls.map(([p]) => p.externalTransactionId);

beforeEach(() => {
  vi.clearAllMocks();
  h.ledger.clear();
  h.multipliersFetch.mockResolvedValue({});
  h.createTransaction.mockImplementation(
    async (p: { externalTransactionId: string; amount: number; toAccountId: number }) => {
      if (!h.ledger.has(p.externalTransactionId))
        h.ledger.set(p.externalTransactionId, { amount: p.amount, toAccountId: p.toAccountId });
      return { transactionId: `ledger:${p.externalTransactionId}` };
    }
  );
});

describe('processCompleteBuzzTransaction (Paddle webhook) credits what the transaction record says', () => {
  it("credits the Buzz amount on Paddle's transaction record", async () => {
    // Two distinct amounts, so a hard-coded or otherwise-derived figure cannot pass both.
    await processCompleteBuzzTransaction(
      paddleTransaction('txn_amount_a', { userId: CAMEL_USER, buzzAmount: CAMEL_BUZZ })
    );
    await processCompleteBuzzTransaction(
      paddleTransaction('txn_amount_b', { userId: CAMEL_USER, buzzAmount: OTHER_BUZZ })
    );

    expect(credited()).toEqual([
      { amount: CAMEL_BUZZ, toAccountId: CAMEL_USER },
      { amount: OTHER_BUZZ, toAccountId: CAMEL_USER },
    ]);
  });

  // An unread user key leaves no target account, which the ledger call rejects; `resolves` turns
  // that into this test's own failure rather than an incidental throw.
  it('reads camelCase userId / buzzAmount', async () => {
    await expect(
      processCompleteBuzzTransaction(
        paddleTransaction('txn_camel', { userId: CAMEL_USER, buzzAmount: CAMEL_BUZZ })
      )
    ).resolves.toBeUndefined();

    expect(credited()).toEqual([{ amount: CAMEL_BUZZ, toAccountId: CAMEL_USER }]);
  });

  it("reads Paddle's snake_case user_id / buzz_amount", async () => {
    await expect(
      processCompleteBuzzTransaction(
        paddleTransaction('txn_snake', { user_id: SNAKE_USER, buzz_amount: SNAKE_BUZZ })
      )
    ).resolves.toBeUndefined();

    expect(credited()).toEqual([{ amount: SNAKE_BUZZ, toAccountId: SNAKE_USER }]);
  });

  it('keys the credit on the Paddle transaction id, so completing it twice credits once', async () => {
    const tx = paddleTransaction('txn_twice', { userId: CAMEL_USER, buzzAmount: CAMEL_BUZZ });
    await processCompleteBuzzTransaction(tx);
    await processCompleteBuzzTransaction(tx);

    expect(ledgerKeys()).toEqual(['txn_twice', 'txn_twice']);
    expect(credited()).toEqual([{ amount: CAMEL_BUZZ, toAccountId: CAMEL_USER }]);
  });

  it('credits two different transactions separately (control for the idempotency key)', async () => {
    await processCompleteBuzzTransaction(
      paddleTransaction('txn_first', { userId: CAMEL_USER, buzzAmount: CAMEL_BUZZ })
    );
    await processCompleteBuzzTransaction(
      paddleTransaction('txn_second', { user_id: SNAKE_USER, buzz_amount: SNAKE_BUZZ })
    );

    expect(ledgerKeys()).toEqual(['txn_first', 'txn_second']);
    expect(credited()).toEqual([
      { amount: CAMEL_BUZZ, toAccountId: CAMEL_USER },
      { amount: SNAKE_BUZZ, toAccountId: SNAKE_USER },
    ]);
  });

  it('refuses a transaction with no Buzz line item and credits nothing', async () => {
    await expect(
      processCompleteBuzzTransaction(
        paddleTransaction('txn_membership', {
          type: 'membership',
          userId: CAMEL_USER,
          buzzAmount: CAMEL_BUZZ,
        })
      )
    ).rejects.toThrow('Could not find Buzz item in transaction');
    expect(h.createTransaction).not.toHaveBeenCalled();
  });
});
