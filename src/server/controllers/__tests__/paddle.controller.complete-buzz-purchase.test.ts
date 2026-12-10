import { beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';

/**
 * `paddle.processCompleteBuzzTransaction` is called from the purchase page with only a Paddle
 * transaction id. What it credits must come from the transaction Paddle returns for that id: it
 * must be paid, created for the caller, and priced at the Buzz it grants.
 *
 * Paddle's `transactions.get` is faked with an in-memory store. The Buzz ledger is faked with its
 * documented contract: an `externalTransactionId` it already holds is answered with the existing
 * transaction and moves nothing.
 */

import type * as BuzzClient from '@civitai/buzz';
import type * as PaddleClient from '~/server/paddle/client';
import type * as Caches from '~/server/redis/caches';

const h = vi.hoisted(() => ({
  transactions: new Map<string, Record<string, any>>(),
  getTransaction: vi.fn(),
  ledger: new Map<string, { amount: number; toAccountId: number }>(),
  createTransaction: vi.fn(),
  multipliersFetch: vi.fn(),
}));

vi.mock('~/server/paddle/client', async (importOriginal) => ({
  ...(await importOriginal<typeof PaddleClient>()),
  getTransactionById: async (id: string) => {
    h.getTransaction(id);
    const tx = h.transactions.get(id);
    if (!tx) throw new Error(`Paddle: transaction ${id} not found`);
    return structuredClone(tx);
  },
}));

vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof Caches>()),
  userMultipliersCache: { fetch: h.multipliersFetch, refresh: vi.fn() },
}));

vi.mock('@civitai/buzz', async (importOriginal) => ({
  ...(await importOriginal<typeof BuzzClient>()),
  createBuzzClient: () => ({
    createTransaction: (...args: any[]) => h.createTransaction(...args),
    // The bank (account 0) is always funded; only its existence is read.
    getAccount: async (id: number) => ({ id, balance: 0 }),
  }),
}));

vi.mock('~/server/services/rewards-bonus-event.service', () => ({
  getActiveRewardsBonusEvent: async () => null,
}));

vi.mock('~/server/services/cosmetic.service', () => ({ grantCosmetics: vi.fn() }));

import { processCompleteBuzzTransactionHandler } from '~/server/controllers/paddle.controller';

const OWNER = 4101;
const OTHER = 4202;
// 1234 cents buys 12,340 Buzz. Below every bulk-bonus threshold, so the credit is exactly this.
const UNIT = 1234;
const BUZZ = 12340;

function seed(
  id: string,
  {
    status = 'completed',
    meta = {},
    unitPrice = String(UNIT),
  }: { status?: string; meta?: Record<string, unknown>; unitPrice?: string } = {}
) {
  h.transactions.set(id, {
    id,
    status,
    customerId: 'ctm_1',
    details: { totals: { total: String(UNIT) } },
    items: [
      {
        quantity: 1,
        price: {
          unitPrice: { amount: unitPrice, currencyCode: 'USD' },
          customData: {
            type: 'buzzPurchase',
            unitAmount: UNIT,
            buzzAmount: BUZZ,
            userId: OWNER,
            ...meta,
          },
        },
      },
    ],
  });
  return id;
}

function complete(id: string, userId = OWNER) {
  return processCompleteBuzzTransactionHandler({
    ctx: { user: { id: userId } } as never,
    input: { id },
  });
}

/** What the ledger holds: one entry per distinct externalTransactionId. */
const credited = () => [...h.ledger.values()];

beforeEach(() => {
  vi.clearAllMocks();
  h.transactions.clear();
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

describe('paddle.processCompleteBuzzTransaction — credits what Paddle says was paid, to who paid it', () => {
  it('credits a completed purchase to its buyer (control)', async () => {
    await complete(seed('txn_ok'));

    expect(h.getTransaction).toHaveBeenCalledWith('txn_ok');
    expect(credited()).toEqual([{ amount: BUZZ, toAccountId: OWNER }]);
  });

  it('credits a paid purchase that Paddle has not marked completed yet (control)', async () => {
    await complete(seed('txn_paid', { status: 'paid' }));

    expect(credited()).toEqual([{ amount: BUZZ, toAccountId: OWNER }]);
  });

  it.each(['draft', 'ready', 'billed', 'past_due', 'canceled'])(
    'refuses a %s transaction and credits nothing',
    async (status) => {
      await expect(complete(seed(`txn_${status}`, { status }))).rejects.toThrow(
        'Unable to complete this purchase'
      );
      expect(h.createTransaction).not.toHaveBeenCalled();
    }
  );

  it("refuses another user's purchase and credits nobody", async () => {
    await expect(complete(seed('txn_theirs'), OTHER)).rejects.toThrow(
      'Unable to complete this purchase'
    );
    expect(h.createTransaction).not.toHaveBeenCalled();
  });

  it("refuses another user's purchase written in Paddle's snake_case", async () => {
    const id = seed('txn_snake', { meta: { userId: undefined, user_id: OWNER } });
    await expect(complete(id, OTHER)).rejects.toThrow('Unable to complete this purchase');
    expect(h.createTransaction).not.toHaveBeenCalled();

    await complete(id, OWNER);
    expect(credited()).toEqual([{ amount: BUZZ, toAccountId: OWNER }]);
  });

  it("credits the amount on Paddle's record", async () => {
    // A second, distinct amount so a hard-coded or client-derived figure cannot pass both.
    const id = seed('txn_777', {
      unitPrice: '777',
      meta: { unitAmount: 777, buzzAmount: 7770 },
    });
    await complete(id);
    expect(credited()).toEqual([{ amount: 7770, toAccountId: OWNER }]);
  });

  it('refuses a Buzz amount its price does not pay for, and credits nothing', async () => {
    const id = seed('txn_overstated', { meta: { buzzAmount: BUZZ * 10 } });
    await expect(complete(id)).rejects.toThrow('Unable to complete this purchase');
    expect(h.createTransaction).not.toHaveBeenCalled();
  });

  it('refuses a transaction with no Buzz line item', async () => {
    const id = seed('txn_other', { meta: { type: 'membership' } });
    await expect(complete(id)).rejects.toThrow();
    expect(h.createTransaction).not.toHaveBeenCalled();
  });

  it('credits once when the purchase is completed twice', async () => {
    const id = seed('txn_twice');
    await complete(id);
    await complete(id);

    expect(credited()).toEqual([{ amount: BUZZ, toAccountId: OWNER }]);
    const keys = h.createTransaction.mock.calls.map(([p]) => p.externalTransactionId);
    expect(keys).toEqual(['txn_twice', 'txn_twice']);
  });
});
