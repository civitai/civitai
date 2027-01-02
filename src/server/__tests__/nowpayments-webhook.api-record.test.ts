import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { TransactionType } from '~/shared/constants/buzz.constants';

/**
 * The NOWPayments webhook runs into the real processDeposit and the real retry sweep. What they
 * record and credit must be NOWPayments' own record of the payment; a paid IPN NOWPayments cannot
 * confirm yet waits for the sweep, credited to no one and shown to no one; and a payment delivered
 * again must credit and notify once.
 */

const {
  caller,
  grantBuzzPurchase,
  getTransactionByExternalId,
  signalSend,
  createNotification,
  handGrants,
  scan,
} = vi.hoisted(() => ({
  caller: {
    validateWebhookEvent: vi.fn(),
    getPaymentStatus: vi.fn(),
    lookupPayment: vi.fn(),
    getPriceEstimate: vi.fn(),
  },
  grantBuzzPurchase: vi.fn(),
  getTransactionByExternalId: vi.fn(),
  signalSend: vi.fn(),
  createNotification: vi.fn(),
  // Tips into the user's yellow account; the only hand grants these tests need.
  handGrants: [] as { description: string; fromAccountId: number; date?: Date }[],
  // Runs on each page the hand-grant scan reads; what it returns is the next page's cursor.
  scan: { pages: 0, onPage: async (): Promise<string | null> => null },
}));

vi.mock('~/env/server', () => ({
  env: {
    NOW_PAYMENTS_IPN_KEY: 'ipn-secret',
    NEXTAUTH_URL: 'https://civitai.test',
    LOGGING: '',
    NOWPAYMENTS_SUPPORT_EMAIL: 'support@nowpayments.test',
  },
}));
vi.mock('~/server/prom/http-errors', () => ({ instrumentApiResponse: vi.fn() }));
vi.mock('~/server/clickhouse/client', () => ({
  trackWebhookEvent: vi.fn(() => Promise.resolve()),
}));
vi.mock('~/server/http/nowpayments/nowpayments.caller', () => ({ default: caller }));
vi.mock('~/server/services/buzz.service', () => ({
  grantBuzzPurchase,
  getTransactionByExternalId,
  getMultipliersForUser: vi.fn(async () => ({ purchasesMultiplier: 1 })),
  buzzService: {
    getAccountTransactions: vi.fn(
      async (
        userId: number,
        { accountType, query }: { accountType: string; query: { type: number; start: Date } }
      ) => {
        if (++scan.pages > 500) return { cursor: null, transactions: [] };
        return {
          cursor: await scan.onPage(),
          transactions:
            accountType === 'yellow' && query.type === TransactionType.Tip
              ? handGrants
                  .filter((g) => (g.date ?? new Date()) >= query.start)
                  .map((g) => ({
                    ...g,
                    type: 'Tip',
                    toAccountId: userId,
                    toAccountType: 'User',
                    fromAccountType: 'User',
                    amount: 9500,
                    date: (g.date ?? new Date()).toISOString(),
                  }))
              : [],
        };
      }
    ),
  },
}));
vi.mock('~/server/services/referral.service', () => ({
  recordBuzzPurchaseKickback: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/notification.service', () => ({ createNotification }));
vi.mock('~/utils/signal-client', () => ({ signalClient: { send: signalSend } }));

const handler = (await import('~/pages/api/webhooks/nowpayments')).default;
const { LATE_DEPOSITS_KEY, LATE_PROGRESS_KEY } = await import(
  '~/server/services/nowpayments-late-deposits'
);
const { retryFailedDeposits, getDepositHistory, reconcileDeposits, watchOpenDeposits } =
  await import('~/server/services/nowpayments.service');
const { notifyStuckCryptoDepositsJob } = await import('~/server/jobs/notify-stuck-crypto-deposits');
const { watchOpenNowpaymentsJob } = await import('~/server/jobs/watch-open-nowpayments');
const { openCryptoDepositDigestEmail } = await import(
  '~/server/email/templates/openCryptoDepositDigest.email'
);

/** NowPayments' /estimate, at USD prices implied by real $20 deposits; it 404s on anything else. */
const USD_PER_UNIT: Record<string, number> = {
  btc: 47_000,
  doge: 0.0464,
  sol: 104.3,
  bnbbsc: 696,
  eth: 562,
  ethbase: 562,
  pyusd: 1,
  usdtbsc: 1,
  shib: 0.00001,
};
/** Amounts /estimate refuses under: dust, and 1 unit of a low-value coin. */
const MIN_ESTIMATE: Record<string, number> = { ethbase: 0.0001, shib: 100_000 };

const PAYMENT_ID = 12345;
const ROW = BigInt(PAYMENT_ID);

const apiPayment = (over: Record<string, unknown> = {}) => ({
  payment_id: PAYMENT_ID,
  payment_status: 'finished',
  order_id: 'user:42',
  outcome_amount: 9.5,
  actually_paid: 10,
  pay_currency: 'btc',
  pay_address: '0xaddr',
  payin_hash: '0xhash',
  ...over,
});

const ipn = (over: Record<string, unknown> = {}) => ({
  payment_id: PAYMENT_ID,
  payment_status: 'finished',
  order_id: 'user:42',
  outcome_amount: 9.5,
  actually_paid: 10,
  pay_currency: 'btc',
  pay_address: '0xaddr',
  fee: { currency: 'usdc', depositFee: '0.1', serviceFee: '0.2', withdrawalFee: '0' },
  ...over,
});

async function deliver(body: unknown) {
  const req = { method: 'POST', headers: { 'x-nowpayments-sig': 'sig' }, body };
  let statusCode = 0;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json: () => res,
    send: () => res,
    setHeader: () => res,
    end: () => res,
    _status: () => statusCode,
  };
  await handler(req as never, res as never);
  return res;
}

// An in-memory CryptoDeposit table answering the filters the code under test uses.
type Row = Record<string, any>;
const deposits = new Map<bigint, Row>();
const grantedIds = new Set<string>();

const matches = (row: Row, where: Record<string, any> = {}): boolean =>
  Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((alt) => matches(row, alt));
    const value = row[key];
    if (cond === null) return value == null;
    if (typeof cond !== 'object' || typeof cond === 'bigint') return value === cond;
    if ('in' in cond && !cond.in.includes(value)) return false;
    if ('notIn' in cond && cond.notIn.includes(value)) return false;
    if ('lt' in cond && !(value < cond.lt)) return false;
    if ('gt' in cond && !(value > cond.gt)) return false;
    if ('gte' in cond && !(value >= cond.gte)) return false;
    const known = ['in', 'notIn', 'lt', 'gt', 'gte'];
    if (Object.keys(cond).some((op) => !known.includes(op))) throw new Error(`fake: ${key}`);
    return true;
  });
const applyData = (row: Row, data: Row) => {
  for (const [key, value] of Object.entries(data)) {
    row[key] =
      value && typeof value === 'object' && 'increment' in value
        ? (row[key] ?? 0) + value.increment
        : value;
  }
};
const seed = (row: Row) =>
  deposits.set(row.paymentId, {
    retryCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    stuckNotifiedAt: null,
    ...row,
  });

beforeEach(() => {
  vi.clearAllMocks();
  deposits.clear();
  grantedIds.clear();
  caller.validateWebhookEvent.mockReset().mockReturnValue({ isValid: true });
  caller.getPriceEstimate
    .mockReset()
    .mockImplementation(async ({ amount, currency_from, currency_to }) =>
      USD_PER_UNIT[currency_from] &&
      currency_to === 'usd' &&
      amount >= (MIN_ESTIMATE[currency_from] ?? 0)
        ? {
            currency_from,
            currency_to,
            amount_from: amount,
            estimated_amount: amount * USD_PER_UNIT[currency_from],
          }
        : null
    );
  caller.getPaymentStatus.mockReset().mockResolvedValue(apiPayment());
  // The webhook's lookup answers what getPaymentStatus would, plus the HTTP status of a miss.
  caller.lookupPayment.mockReset().mockImplementation(async (id: number) => {
    const payment = await caller.getPaymentStatus(id);
    return { payment, status: payment ? 200 : 404 };
  });
  signalSend.mockReset().mockResolvedValue(undefined);
  createNotification.mockReset().mockResolvedValue(undefined);
  // The Buzz service answers a repeated external id with the first transaction's id, not a conflict.
  grantBuzzPurchase.mockReset().mockImplementation(async ({ externalTransactionId }) => {
    grantedIds.add(externalTransactionId);
    return `tx-${[...grantedIds].indexOf(externalTransactionId) + 1}`;
  });
  dbMock.dbRead.cryptoWallet.findUnique.mockResolvedValue({ chain: 'evm' });
  // Reads return copies, as Prisma does, so a caller holding a row sees no later writes.
  const findUnique = async ({ where }: { where: { paymentId: bigint } }) => {
    const row = deposits.get(where.paymentId);
    return row ? structuredClone(row) : null;
  };
  dbMock.dbRead.cryptoDeposit.findUnique.mockImplementation(findUnique);
  dbMock.dbWrite.cryptoDeposit.findUnique.mockImplementation(findUnique);
  getTransactionByExternalId.mockReset().mockResolvedValue(null);
  handGrants.length = 0;
  scan.pages = 0;
  scan.onPage = async () => null;
  dbMock.dbRead.cryptoDeposit.findMany.mockImplementation(
    async ({ where, take }: { where: Row; take?: number }) =>
      [...deposits.values()]
        .filter((row) => matches(row, where))
        .slice(0, take)
        .map((row) => structuredClone(row))
  );
  dbMock.dbRead.cryptoDeposit.count.mockImplementation(
    async ({ where }: { where: Row }) =>
      [...deposits.values()].filter((r) => matches(r, where)).length
  );
  dbMock.dbWrite.cryptoDeposit.upsert.mockImplementation(
    async ({
      where,
      create,
      update,
    }: {
      where: { paymentId: bigint };
      create: Row;
      update: Row;
    }) => {
      const existing = deposits.get(where.paymentId);
      if (existing) applyData(existing, update);
      else seed(create);
      return deposits.get(where.paymentId);
    }
  );
  dbMock.dbWrite.cryptoDeposit.updateMany.mockImplementation(
    async ({ where, data }: { where: Row; data: Row }) => {
      const hit = [...deposits.values()].filter((row) => matches(row, where));
      hit.forEach((row) => applyData(row, data));
      return { count: hit.length };
    }
  );
  dbMock.dbWrite.cryptoDeposit.update.mockImplementation(
    async ({ where, data }: { where: { paymentId: bigint }; data: Row }) => {
      const row = deposits.get(where.paymentId)!;
      applyData(row, data);
      return row;
    }
  );
});

describe('nowpayments webhook: the payment comes from NOWPayments', () => {
  it('credits the owner and amount NOWPayments reports, not the ones in the request', async () => {
    const res = await deliver(ipn({ order_id: 'user:99', outcome_amount: 500 }));

    expect(res._status()).toBe(200);
    expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
    expect(grantBuzzPurchase).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 42, amount: 9500 })
    );
    expect(deposits.get(ROW)).toMatchObject({ userId: 42, outcomeAmount: 9.5, depositFee: null });
    expect(signalSend.mock.calls.map(([call]) => call.userId)).toEqual([42]);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        stage: 'payment-mismatch',
        paymentId: PAYMENT_ID,
        fields: ['order_id', 'outcome_amount'],
      })
    );
  });

  it('records the owner NOWPayments reports for a payment still confirming', async () => {
    caller.getPaymentStatus.mockResolvedValue(
      apiPayment({ payment_status: 'confirming', outcome_amount: null })
    );

    await deliver(ipn({ payment_status: 'confirming', order_id: 'user:99' }));

    expect(deposits.get(ROW)).toMatchObject({ userId: 42, status: 'confirming' });
    expect(signalSend.mock.calls.map(([call]) => call.userId)).toEqual([42]);
  });

  it('takes no fees or fiat value from the notification', async () => {
    await deliver(ipn({ actually_paid_at_fiat: 10 }));

    expect(deposits.get(ROW)).toMatchObject({ depositFee: null, serviceFee: null, paidFiat: null });
  });

  it('spends no lookup on a deposit already credited', async () => {
    seed({
      paymentId: ROW,
      userId: 42,
      status: 'finished',
      payCurrency: 'btc',
      buzzCredited: 9500,
    });

    const res = await deliver(ipn());

    expect(res._status()).toBe(200);
    expect(caller.lookupPayment).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'finished', buzzCredited: 9500 });
    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(signalSend).not.toHaveBeenCalled();
  });

  it.each([
    [{ payment_status: 'finished' }, { outcome_amount: null }],
    [
      { payment_status: 'partially_paid' },
      { payment_status: 'partially_paid', outcome_amount: null },
    ],
    [{ payment_status: 'confirming' }, { outcome_amount: 0 }],
  ])(
    'leaves a payment NOWPayments reports paid without an amount to the sweep (%o, %o)',
    async (ipnOver, apiOver) => {
      caller.getPaymentStatus.mockResolvedValue(apiPayment(apiOver));

      await deliver(ipn(ipnOver));

      expect(grantBuzzPurchase).not.toHaveBeenCalled();
      expect(deposits.get(ROW)).toMatchObject({ status: 'buzz_failed', userId: 42 });
      expect(signalSend).not.toHaveBeenCalled();
    }
  );
});

describe('nowpayments webhook: a paid IPN NOWPayments cannot confirm yet', () => {
  it.each([
    ['NOWPayments has no such payment', {}, null],
    ['NOWPayments does not report it as paid yet', {}, { payment_status: 'confirming' }],
    [
      'NOWPayments does not report a partial payment as paid yet',
      { payment_status: 'partially_paid' },
      { payment_status: 'confirming' },
    ],
    ['NOWPayments returns a different payment', {}, { payment_id: 54321 }],
  ])(
    'asks for redelivery and leaves an unverified row when %s',
    async (_case, ipnOver, apiOver) => {
      caller.getPaymentStatus.mockResolvedValue(apiOver && apiPayment(apiOver));

      const res = await deliver(ipn({ order_id: 'user:99', ...ipnOver }));

      expect(res._status()).toBe(400);
      expect(grantBuzzPurchase).not.toHaveBeenCalled();
      expect(signalSend).not.toHaveBeenCalled();
      expect(createNotification).not.toHaveBeenCalled();
      expect(deposits.get(ROW)).toMatchObject({ status: 'unverified', userId: 99 });
    }
  );

  it('leaves a deposit marked finished without credit as it is while the lookup is down', async () => {
    seed({
      paymentId: ROW,
      userId: 42,
      status: 'finished',
      payCurrency: 'btc',
      buzzCredited: null,
    });
    caller.getPaymentStatus.mockResolvedValue(null);

    await deliver(ipn());

    expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
  });

  it('hands the sweep a deposit another delivery creates while this one records it', async () => {
    caller.getPaymentStatus.mockResolvedValue(apiPayment({ payment_status: 'confirming' }));
    const upsert = dbMock.dbWrite.cryptoDeposit.upsert.getMockImplementation()!;
    dbMock.dbWrite.cryptoDeposit.upsert.mockImplementationOnce(async (args: never) => {
      seed({ paymentId: ROW, userId: 42, status: 'confirming', payCurrency: 'btc' });
      return upsert(args);
    });

    await deliver(ipn());
    expect(deposits.get(ROW)).toMatchObject({ status: 'buzz_failed', userId: 42 });

    caller.getPaymentStatus.mockResolvedValue(apiPayment());
    await retryFailedDeposits();
    expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
    expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
  });

  it('keeps a paid claim on the sweep when it lands while a confirming IPN is being recorded', async () => {
    caller.getPaymentStatus.mockResolvedValue(apiPayment({ payment_status: 'confirming' }));
    const read = dbMock.dbWrite.cryptoDeposit.findUnique.getMockImplementation()!;
    let landed = false;
    dbMock.dbWrite.cryptoDeposit.findUnique.mockImplementation(async (args: any) => {
      const row = await read(args);
      if (!landed && args.select?.payAmount) {
        landed = true;
        await deliver(ipn({ order_id: 'user:99' }));
      }
      return row;
    });

    await deliver(ipn({ payment_status: 'confirming' }));
    expect(deposits.get(ROW)).toMatchObject({ status: 'unverified', userId: 42 });

    caller.getPaymentStatus.mockResolvedValue(apiPayment());
    await retryFailedDeposits();
    expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
    expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
  });

  it('keeps a paid claim on the sweep when a verified confirming IPN follows it', async () => {
    caller.getPaymentStatus.mockResolvedValue(apiPayment({ payment_status: 'confirming' }));
    await deliver(ipn({ order_id: 'user:99' }));
    await deliver(ipn({ payment_status: 'confirming', order_id: 'user:99' }));
    expect(deposits.get(ROW)).toMatchObject({ status: 'unverified', userId: 42 });

    caller.getPaymentStatus.mockResolvedValue(apiPayment());
    await retryFailedDeposits();
    expect(deposits.get(ROW)).toMatchObject({ status: 'finished', userId: 42 });
    expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
  });

  it('writes nothing for a confirming IPN NOWPayments cannot find', async () => {
    caller.getPaymentStatus.mockResolvedValue(null);

    const res = await deliver(ipn({ payment_status: 'confirming' }));

    expect(res._status()).toBe(400);
    expect(deposits.size).toBe(0);
  });

  it('hands a confirming deposit NOWPayments already confirmed to the sweep without changing its owner', async () => {
    seed({ paymentId: ROW, userId: 42, status: 'confirming', payCurrency: 'btc', retryCount: 5 });
    caller.getPaymentStatus.mockResolvedValue(null);

    await deliver(ipn({ order_id: 'user:99' }));

    expect(deposits.get(ROW)).toMatchObject({ status: 'buzz_failed', userId: 42, retryCount: 0 });
  });

  // The late sweep re-polls it and fails closed; the retry sweep would not.
  it('leaves a failed deposit for the late sweep without changing its owner', async () => {
    seed({ paymentId: ROW, userId: 42, status: 'failed', payCurrency: 'btc', retryCount: 5 });
    caller.getPaymentStatus.mockResolvedValue(null);

    await deliver(ipn({ order_id: 'user:99' }));

    expect(deposits.get(ROW)).toMatchObject({ status: 'failed', userId: 42 });
  });

  it('keeps a redelivered unconfirmed IPN unverified', async () => {
    caller.getPaymentStatus.mockResolvedValue(null);

    await deliver(ipn({ order_id: 'user:99' }));
    await deliver(ipn({ order_id: 'user:99' }));

    expect(deposits.get(ROW)).toMatchObject({ status: 'unverified', userId: 99 });
  });

  it('treats a lookup that fails outright like one that finds nothing', async () => {
    caller.getPaymentStatus.mockRejectedValue(new Error('socket hang up'));

    const res = await deliver(ipn({ order_id: 'user:99' }));

    expect(res._status()).toBe(400);
    expect(deposits.get(ROW)).toMatchObject({ status: 'unverified' });
  });

  it('shows the unverified row to no one', async () => {
    caller.getPaymentStatus.mockResolvedValue(null);
    await deliver(ipn({ order_id: 'user:99' }));
    seed({ paymentId: 777n, userId: 99, status: 'buzz_failed', payCurrency: 'btc' });
    seed({ paymentId: 778n, userId: 99, status: 'unverified_exhausted', payCurrency: 'btc' });

    const history = await getDepositHistory(99);
    caller.getPaymentStatus.mockClear();
    await notifyStuckCryptoDepositsJob.run({}).result;

    expect(history.deposits.map((d) => d.paymentId)).toEqual([777]);
    expect(history.total).toBe(1);
    // The stuck-deposit notifier looks up the verified row only.
    expect(caller.getPaymentStatus.mock.calls.map(([id]) => String(id))).toEqual(['777']);
  });

  it('credits the owner NOWPayments reports, once, when the sweep can confirm it later', async () => {
    caller.getPaymentStatus.mockResolvedValue(null);
    await deliver(ipn({ order_id: 'user:99', outcome_amount: 500 }));

    caller.getPaymentStatus.mockResolvedValue(apiPayment());
    await retryFailedDeposits();
    await deliver(ipn({ order_id: 'user:99', outcome_amount: 500 }));
    await retryFailedDeposits();

    expect(grantedIds).toEqual(new Set([`np-deposit-${PAYMENT_ID}`]));
    expect(grantBuzzPurchase).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 42, amount: 9500 })
    );
    expect(deposits.get(ROW)).toMatchObject({ status: 'finished', userId: 42, buzzCredited: 9500 });
    expect(signalSend.mock.calls.map(([call]) => call.userId)).toEqual([42]);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it('credits nothing when the sweep is answered with a different payment', async () => {
    caller.getPaymentStatus.mockResolvedValue(null);
    await deliver(ipn({ order_id: 'user:99' }));

    caller.getPaymentStatus.mockResolvedValue(apiPayment({ payment_id: 54321 }));
    await retryFailedDeposits();

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'unverified', retryCount: 1 });
  });

  it('counts a retry when the sweep finds the payment paid without an amount', async () => {
    caller.getPaymentStatus.mockResolvedValue(null);
    await deliver(ipn({ order_id: 'user:99' }));

    caller.getPaymentStatus.mockResolvedValue(apiPayment({ outcome_amount: null }));
    await retryFailedDeposits();

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'buzz_failed', userId: 42, retryCount: 1 });
  });

  it('counts a retry when the sweep cannot write the confirmed deposit', async () => {
    caller.getPaymentStatus.mockResolvedValue(null);
    await deliver(ipn({ order_id: 'user:99' }));

    caller.getPaymentStatus.mockResolvedValue(apiPayment());
    dbMock.dbWrite.cryptoDeposit.upsert.mockRejectedValueOnce(new Error('write failed'));
    await retryFailedDeposits();

    expect(deposits.get(ROW)).toMatchObject({ status: 'unverified', retryCount: 1 });
  });

  it('leaves a deposit credited mid-sweep finished when the sweep gives up on it', async () => {
    seed({ paymentId: ROW, userId: 42, status: 'buzz_failed', payCurrency: 'btc', retryCount: 71 });
    caller.getPaymentStatus.mockImplementation(async () => {
      deposits.get(ROW)!.status = 'finished';
      return null;
    });

    await retryFailedDeposits();

    expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
  });

  it('retries an owed deposit however many unconfirmed claims are waiting', async () => {
    for (let id = 1; id <= 100; id++) {
      seed({ paymentId: BigInt(id), userId: 99, status: 'unverified', payCurrency: 'btc' });
    }
    seed({ paymentId: ROW, userId: 42, status: 'buzz_failed', payCurrency: 'btc' });
    caller.getPaymentStatus.mockResolvedValue(null);

    await retryFailedDeposits();

    const looked = caller.getPaymentStatus.mock.calls.map(([id]) => Number(id));
    expect(looked[0]).toBe(PAYMENT_ID);
    expect(looked.length).toBe(26);
    expect(deposits.get(ROW)).toMatchObject({ retryCount: 1 });
  });

  it('marks a confirmed deposit the sweep can no longer find as failed when it gives up', async () => {
    seed({ paymentId: ROW, userId: 42, status: 'buzz_failed', payCurrency: 'btc', retryCount: 71 });
    caller.getPaymentStatus.mockResolvedValue(null);

    await retryFailedDeposits();

    expect(deposits.get(ROW)).toMatchObject({ status: 'failed', userId: 42 });
  });

  it('never credits a payment NOWPayments never confirms, and says so when the sweep gives up', async () => {
    caller.getPaymentStatus.mockResolvedValue(null);
    await deliver(ipn({ order_id: 'user:99' }));
    deposits.get(ROW)!.retryCount = 71;

    await retryFailedDeposits();
    await retryFailedDeposits();

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(signalSend).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'unverified_exhausted', userId: 99 });
  });
});

// Agreed for civitai/civitai#13154: the webhook follows the same exclusions as the other paths.
describe('nowpayments webhook: a payment on an address older than 72 hours', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const ago = (ms: number) => new Date(Date.now() - ms);
  let readRecord: () => Promise<unknown>;
  const record = (value: unknown) => {
    readRecord = async () => (value === null ? null : { key: LATE_DEPOSITS_KEY, value });
  };
  const excluding = (...excluded: number[]) => record({ since: ago(DAY).toISOString(), excluded });
  const unreadable = () => {
    readRecord = async () => {
      throw new Error('db down');
    };
  };

  beforeEach(() => {
    record(null);
    const findKey = async ({ where }: { where: { key: string } }) =>
      where.key === LATE_DEPOSITS_KEY ? readRecord() : null;
    dbMock.dbRead.keyValue.findUnique.mockImplementation(findKey);
    dbMock.dbWrite.keyValue.findUnique.mockImplementation(findKey);
    caller.getPaymentStatus.mockResolvedValue(apiPayment({ created_at: ago(90 * DAY) }));
  });

  it.each(['excluded', 'dismissed'])(
    'leaves an %s one uncredited, logs it, and asks for no redelivery',
    async (list) => {
      record({ since: ago(DAY).toISOString(), excluded: [], [list]: [PAYMENT_ID] });

      expect((await deliver(ipn()))._status()).toBe(200);
      expect(grantBuzzPurchase).not.toHaveBeenCalled();
      expect(deposits.get(ROW)).toBeUndefined();
      expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({ stage: 'late-deposit-left-alone', paymentId: PAYMENT_ID })
      );
    }
  );

  it.each(['confirming', 'failed'])('still records an excluded one as %s', async (status) => {
    excluding(PAYMENT_ID);
    caller.getPaymentStatus.mockResolvedValue(
      apiPayment({ created_at: ago(90 * DAY), payment_status: status })
    );

    await deliver(ipn({ payment_status: status }));
    expect(deposits.get(ROW)).toMatchObject({ status });
  });

  it('credits one that is not excluded, or while no record exists', async () => {
    await deliver(ipn());
    expect(grantedIds).toEqual(new Set([`np-deposit-${PAYMENT_ID}`]));

    deposits.clear();
    grantedIds.clear();
    excluding(PAYMENT_ID + 1);
    await deliver(ipn());
    expect(grantedIds).toEqual(new Set([`np-deposit-${PAYMENT_ID}`]));
  });

  it('credits an excluded id whose payment is newer, as the creation-date job does', async () => {
    excluding(PAYMENT_ID);
    caller.getPaymentStatus.mockResolvedValue(apiPayment({ created_at: ago(DAY) }));

    await deliver(ipn());
    expect(grantedIds).toEqual(new Set([`np-deposit-${PAYMENT_ID}`]));
  });

  it.each([
    ['no row yet', null, 'unverified'],
    ['an open row', 'confirming', 'buzz_failed'],
  ])(
    'keeps one with %s for the retry sweep while the record cannot be read, then credits it once',
    async (_name, before, kept) => {
      if (before) seed({ paymentId: ROW, userId: 42, status: before, payCurrency: 'btc' });
      unreadable();

      expect((await deliver(ipn()))._status()).toBe(400);
      await retryFailedDeposits();
      const answer = caller.getPaymentStatus.getMockImplementation()!;
      caller.getPaymentStatus.mockResolvedValue(null);
      await retryFailedDeposits();
      caller.getPaymentStatus.mockImplementation(answer);
      expect(grantBuzzPurchase).not.toHaveBeenCalled();
      expect(deposits.get(ROW)).toMatchObject({ status: kept, retryCount: 0 });

      excluding(PAYMENT_ID + 1);
      await retryFailedDeposits();
      expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
      expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
    }
  );

  it.each(['failed', 'expired'])(
    'leaves a row already %s to the daily check while the record cannot be read',
    async (status) => {
      seed({
        paymentId: ROW,
        userId: 42,
        status,
        payCurrency: 'btc',
        createdAt: ago(5 * DAY),
      });
      unreadable();

      expect((await deliver(ipn()))._status()).toBe(400);
      await watchOpenDeposits();
      expect(grantBuzzPurchase).not.toHaveBeenCalled();
      expect(deposits.get(ROW)).toMatchObject({ status });

      excluding(PAYMENT_ID + 1);
      await watchOpenDeposits();
      expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
      expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
    }
  );

  describe('when hand grants may already cover it', () => {
    const possibleStaffGrant = () =>
      void handGrants.push({ description: 'for your deposit', fromAccountId: 0 });
    const neverEnding = () => {
      handGrants.push({ description: 'thanks', fromAccountId: 77 });
      scan.onPage = async () => new Date().toISOString();
    };

    it.each([
      ['a staff grant may be for it', possibleStaffGrant],
      ['the scan cannot finish', neverEnding],
    ])('holds it when %s, as the other paths do', async (_name, unsure) => {
      excluding(PAYMENT_ID + 1);
      unsure();

      expect((await deliver(ipn()))._status()).toBe(200);
      expect((await deliver(ipn()))._status()).toBe(200);
      expect(grantBuzzPurchase).not.toHaveBeenCalled();
      expect(deposits.get(ROW)).toMatchObject({ status: 'held' });
    });

    it.each([
      ['no row yet', undefined],
      ['a row created today', 'confirming'],
    ])('finds a staff grant made weeks ago for one with %s', async (_name, before) => {
      if (before) seed({ paymentId: ROW, userId: 42, status: before, payCurrency: 'btc' });
      excluding(PAYMENT_ID + 1);
      handGrants.push({
        description: `Crypto deposit ${PAYMENT_ID} not credited`,
        fromAccountId: 0,
        date: ago(30 * DAY),
      });

      await deliver(ipn());
      expect(grantBuzzPurchase).not.toHaveBeenCalled();
      expect(deposits.get(ROW)).toMatchObject({ status: 'held' });
    });

    it('emails a person about a held one the late job would never list', async () => {
      const send = vi.spyOn(openCryptoDepositDigestEmail, 'send').mockResolvedValue(undefined);
      const progress = { readTo: new Date().toISOString(), unread: null, open: [] };
      const value = { since: ago(DAY).toISOString(), excluded: [] };
      const findKey = async ({ where: { key } }: { where: { key: string } }) =>
        key === LATE_DEPOSITS_KEY
          ? { key, value }
          : key === LATE_PROGRESS_KEY
          ? { key, value: progress }
          : null;
      dbMock.dbRead.keyValue.findUnique.mockImplementation(findKey);
      dbMock.dbWrite.keyValue.findUnique.mockImplementation(findKey);
      dbMock.dbRead.keyValue.findMany.mockResolvedValue([]);
      caller.getPaymentStatus.mockResolvedValue(
        apiPayment({ created_at: ago(90 * DAY), updated_at: ago(2 * DAY) })
      );

      await watchOpenNowpaymentsJob.run({}).result;
      expect(send).not.toHaveBeenCalled();

      possibleStaffGrant();
      await deliver(ipn());
      await watchOpenNowpaymentsJob.run({}).result;
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toMatchObject({
        items: [],
        listed: [],
        late: {
          items: [{ paymentId: String(PAYMENT_ID), reason: 'held', status: 'held' }],
          problem: null,
        },
      });
      send.mockRestore();
    });

    it.each([
      ['a newer payment', () => excluding(), DAY],
      ['one delivered while no record exists', () => record(null), 90 * DAY],
    ])('still credits %s', async (_name, setRecord, age) => {
      setRecord();
      possibleStaffGrant();
      caller.getPaymentStatus.mockResolvedValue(apiPayment({ created_at: ago(age) }));

      await deliver(ipn());
      expect(grantedIds).toEqual(new Set([`np-deposit-${PAYMENT_ID}`]));
    });

    it('credits nothing when the scan fails, and leaves it to the retry sweep', async () => {
      excluding(PAYMENT_ID + 1);
      scan.onPage = async () => {
        throw new Error('ledger down');
      };

      await deliver(ipn());
      expect(grantBuzzPurchase).not.toHaveBeenCalled();

      scan.onPage = async () => null;
      await retryFailedDeposits();
      expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
      expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
    });

    it.each([
      ['no row yet', null, 'unverified'],
      ['an open row', 'confirming', 'buzz_failed'],
    ])('saves one with %s for the retry sweep before it scans', async (_name, before, saved) => {
      if (before) seed({ paymentId: ROW, userId: 42, status: before, payCurrency: 'btc' });
      excluding(PAYMENT_ID + 1);
      const during: unknown[] = [];
      scan.onPage = async () => {
        during.push(deposits.get(ROW)?.status);
        return null;
      };

      await deliver(ipn());
      expect(new Set(during)).toEqual(new Set([saved]));
      expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
    });

    it('credits it once when the notice is repeated during a scan longer than the lock', async () => {
      excluding(PAYMENT_ID + 1);
      const locks = new Map<string, { value: string; until: number }>();
      const live = (key: string) => {
        const lock = locks.get(key);
        return lock && lock.until > Date.now() ? lock : undefined;
      };
      redisMock.redis.set.mockImplementation(
        async (key: string, value: string, { PX }: { PX: number }) => {
          if (live(key)) return null;
          locks.set(key, { value, until: Date.now() + PX });
          return 'OK';
        }
      );
      redisMock.redis.eval.mockImplementation(
        async (script: string, { keys: [key], arguments: [value, ttl] }: any) => {
          const lock = live(key);
          if (lock?.value !== value) return 0;
          if (script.includes('pexpire')) lock!.until = Date.now() + Number(ttl);
          else locks.delete(key);
          return 1;
        }
      );
      vi.useFakeTimers();
      try {
        let finishScan!: () => void;
        const scanning = new Promise<void>((resolve) => (finishScan = resolve));
        scan.onPage = async () => {
          await scanning;
          return null;
        };
        const first = deliver(ipn());
        await vi.advanceTimersByTimeAsync(90_000);
        scan.onPage = async () => null;

        await deliver(ipn());
        expect(grantBuzzPurchase).not.toHaveBeenCalled();

        finishScan();
        await first;
        expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
        expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
      } finally {
        vi.useRealTimers();
        redisMock.redis.set.mockImplementation(async () => 'OK');
        redisMock.redis.eval.mockReset();
      }
    });
  });
});

describe('nowpayments webhook: telling the user', () => {
  it('tells the user when a confirming deposit is paid', async () => {
    caller.getPaymentStatus.mockResolvedValueOnce(
      apiPayment({ payment_status: 'confirming', outcome_amount: null })
    );
    await deliver(ipn({ payment_status: 'confirming' }));
    await deliver(ipn());

    expect(signalSend.mock.calls.map(([call]) => call.data.status)).toEqual([
      'confirming',
      'finished',
    ]);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it('tells the user when a confirming deposit fails', async () => {
    caller.getPaymentStatus
      .mockResolvedValueOnce(apiPayment({ payment_status: 'confirming', outcome_amount: null }))
      .mockResolvedValueOnce(apiPayment({ payment_status: 'failed', outcome_amount: null }));
    await deliver(ipn({ payment_status: 'confirming' }));
    await deliver(ipn({ payment_status: 'failed' }));

    expect(signalSend.mock.calls.map(([call]) => call.data.status)).toEqual([
      'confirming',
      'failed',
    ]);
  });

  it('tells the user when a deposit already marked finished is credited late', async () => {
    seed({
      paymentId: ROW,
      status: 'finished',
      userId: 42,
      buzzCredited: null,
      payCurrency: 'btc',
    });

    await deliver(ipn());

    expect(grantedIds).toEqual(new Set([`np-deposit-${PAYMENT_ID}`]));
    expect(signalSend).toHaveBeenCalledTimes(1);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it('still notifies the user when the signal fails', async () => {
    signalSend.mockRejectedValueOnce(new Error('signal down'));

    const res = await deliver(ipn());

    expect(res._status()).toBe(200);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it('does not credit again a deposit already credited by hand under the hash NOWPayments reports', async () => {
    getTransactionByExternalId.mockImplementation(async (id: string) =>
      id === 'np-payin-0xhash' ? { transactionId: 'manual' } : null
    );

    await deliver(ipn());

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
  });

  it('signals a repeated confirming notification once', async () => {
    caller.getPaymentStatus.mockResolvedValue(
      apiPayment({ payment_status: 'confirming', outcome_amount: null })
    );

    await deliver(ipn({ payment_status: 'confirming' }));
    await deliver(ipn({ payment_status: 'confirming' }));

    expect(signalSend).toHaveBeenCalledTimes(1);
  });

  it('credits, signals and notifies once when the same payment is delivered twice', async () => {
    const first = await deliver(ipn());
    const second = await deliver(ipn());

    expect([first._status(), second._status()]).toEqual([200, 200]);
    expect(grantedIds).toEqual(new Set([`np-deposit-${PAYMENT_ID}`]));
    expect(signalSend).toHaveBeenCalledTimes(1);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });
});

describe('nowpayments webhook: a payment support already paid by hand', () => {
  beforeEach(() => {
    handGrants.push({ description: `Crypto deposit ${PAYMENT_ID} not credited`, fromAccountId: 0 });
  });

  it('holds the deposit instead of crediting it, and tells the user nothing was credited', async () => {
    const res = await deliver(ipn());

    expect(res._status()).toBe(200);
    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held', buzzCredited: null });
    expect(signalSend.mock.calls.map(([call]) => call.data.status)).toEqual(['held']);
    expect(createNotification).not.toHaveBeenCalled();
  });

  it('keeps it held through redelivery, the retry sweep and the stuck-deposit job', async () => {
    await deliver(ipn());
    await deliver(ipn());
    await retryFailedDeposits();
    caller.getPaymentStatus.mockClear();
    await notifyStuckCryptoDepositsJob.run({}).result;

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held' });
    expect(signalSend).toHaveBeenCalledTimes(1);
    expect(caller.getPaymentStatus).not.toHaveBeenCalled();
  });

  it('spends no lookup on a held deposit delivered again', async () => {
    await deliver(ipn());
    caller.lookupPayment.mockClear();

    const res = await deliver(ipn());

    expect(res._status()).toBe(200);
    expect(caller.lookupPayment).not.toHaveBeenCalled();
  });

  it('holds an inflated deposit on the hand grant, before valuing what was paid', async () => {
    caller.getPaymentStatus.mockResolvedValue(
      apiPayment({
        pay_currency: 'ethbase',
        actually_paid: 0.03558052,
        outcome_amount: 41662.2080023,
      })
    );

    await deliver(ipn());

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held' });
    expect(caller.getPriceEstimate).not.toHaveBeenCalled();
  });

  it('credits as usual when the citing grant came from another user', async () => {
    handGrants[0].fromAccountId = 77;

    await deliver(ipn());

    expect(grantedIds).toEqual(new Set([`np-deposit-${PAYMENT_ID}`]));
    expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
  });
});

// Real NowPayments outcomes 100x to millions of times what was paid, on $20 deposit invoices.
const INFLATED: [string, number, number][] = [
  ['bnbbsc', 0.02873562, 12117.3728971],
  ['sol', 0.19174147, 2033.2393701],
  ['ethbase', 0.03558052, 41662.2080023],
  ['eth', 0.02068044, 42808.8094391],
  ['ethbase', 0.0000038, 48882.8559174],
  ['ethbase', 0.0000038, 44050.9897558],
  ['ethbase', 0.00237014, 46353.8293314],
];
// Real deposits that paid far more than the $20 invoice, credited as NowPayments settled them.
const OVERPAID: [string, number, number][] = [
  ['btc', 0.00676017, 313.331233],
  ['pyusd', 254.98, 251.722253],
  ['usdtbsc', 80, 79.03],
  ['shib', 2_000_000, 19.7],
];

describe('nowpayments webhook: an outcome far above what was paid', () => {
  const pays = (pay_currency: string, actually_paid: number, outcome_amount: number) =>
    caller.getPaymentStatus.mockResolvedValue(
      apiPayment({ pay_currency, actually_paid, outcome_amount, price_amount: 20 })
    );

  it.each(INFLATED)('holds a %s deposit of %s that NowPayments settled at %s', async (...row) => {
    pays(...row);

    const res = await deliver(ipn({ outcome_amount: row[2] }));

    expect(res._status()).toBe(200);
    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held', buzzCredited: null });
    expect(createNotification).not.toHaveBeenCalled();
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        message: 'Deposit held: outcome out of line with the amount paid',
        reason: 'outcome_exceeds_paid',
      })
    );
  });

  it('keeps it held through redelivery, the retry sweep and the reconcile sweep', async () => {
    pays('sol', 0.19174147, 2033.2393701);

    await deliver(ipn());
    await deliver(ipn());
    await retryFailedDeposits();
    await reconcileDeposits({ paymentIds: [PAYMENT_ID] });

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held' });
  });

  it('holds an owed deposit the retry sweep finds inflated', async () => {
    seed({ paymentId: ROW, userId: 42, status: 'buzz_failed', payCurrency: 'sol' });
    pays('sol', 0.19174147, 2033.2393701);

    await retryFailedDeposits();

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held' });
  });

  it('holds an inflated deposit the reconcile sweep finds with no IPN', async () => {
    pays('ethbase', 0.03558052, 41662.2080023);

    await reconcileDeposits({ paymentIds: [PAYMENT_ID] });

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held' });
  });

  it('holds a deposit with no paid amount to value', async () => {
    pays('sol', 0, 2033.2393701);

    await deliver(ipn());

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held' });
  });

  it('holds a deposit NowPayments has no rate for, with its own alert, through every sweep', async () => {
    pays('xyz', 1, 20);

    await deliver(ipn());
    await retryFailedDeposits();
    await reconcileDeposits({ paymentIds: [PAYMENT_ID] });

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held', buzzCredited: null });
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        message: 'Deposit held: NowPayments has no USD rate for the currency paid',
        reason: 'paid_rate_unknown',
        payload: expect.objectContaining({ payCurrency: 'xyz' }),
      })
    );
  });

  // /estimate answers 429 or 5xx while NowPayments is down or limiting us: not "no rate". It
  // carries `status` as the caller's error does, so an unlisted currency's 429 is pinned to retry.
  const unavailable = async () => {
    throw Object.assign(new Error('NowPayments /estimate unavailable (HTTP 429)'), { status: 429 });
  };

  it.each([
    ['the first estimate', [unavailable]],
    ['the 1-unit estimate after a dust refusal', [async () => null, unavailable]],
  ])(
    'leaves a deposit to the retry sweep when NowPayments is unavailable on %s',
    async (_, answers) => {
      pays('btc', 0.0002, 9.3);
      for (const answer of answers) caller.getPriceEstimate.mockImplementationOnce(answer);

      await deliver(ipn());
      expect(grantBuzzPurchase).not.toHaveBeenCalled();
      expect(deposits.get(ROW)).toMatchObject({ status: 'buzz_failed' });

      await retryFailedDeposits();

      expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
      expect(grantBuzzPurchase).toHaveBeenCalledWith(expect.objectContaining({ amount: 9300 }));
      expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
    }
  );

  // A listed currency waits for a retry only while NowPayments is down; a refusal short of a 5xx
  // falls through to the list (see 'a currency /estimate cannot price').
  it.each([
    [
      'a 503',
      Object.assign(new Error('NowPayments /estimate unavailable (HTTP 503)'), { status: 503 }),
    ],
    ['no answer', new TypeError('fetch failed')],
  ])('does not value a listed currency from the list on %s', async (_, error) => {
    pays('arcusdc', 20, 19.7);
    caller.getPriceEstimate.mockRejectedValue(error);

    await deliver(ipn());

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'buzz_failed' });
  });

  it('ignores an inflated outcome NowPayments quotes while confirming, and credits the settled one', async () => {
    caller.getPaymentStatus.mockResolvedValue(
      apiPayment({ payment_status: 'confirming', actually_paid: 0.0029, outcome_amount: 40019 })
    );
    await deliver(ipn({ payment_status: 'confirming', outcome_amount: 40019 }));

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(caller.getPriceEstimate).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'confirming' });

    pays('btc', 0.0029, 136.5);
    await deliver(ipn({ outcome_amount: 136.5 }));

    expect(grantBuzzPurchase).toHaveBeenCalledWith(expect.objectContaining({ amount: 136_500 }));
    expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
  });

  // The margin #12408 set: hold above 1.5x the USD value paid plus $5 ($35 on $20 paid).
  it.each([
    [34.9, 'finished'],
    [35.1, 'held'],
  ])('settles 20 USDT paid at a %s outcome as %s', async (outcome, status) => {
    pays('usdtbsc', 20, outcome);

    await deliver(ipn());

    expect(deposits.get(ROW)).toMatchObject({ status });
  });

  it.each(OVERPAID)('credits a %s deposit of %s settled at %s', async (...row) => {
    pays(...row);

    await deliver(ipn());

    expect(grantBuzzPurchase).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 42, amount: Math.floor(row[2] * 1000) })
    );
    expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
  });
});

// Currencies NowPayments takes but /estimate cannot price (it answers 400). Rates as above.
describe('nowpayments webhook: a currency /estimate cannot price', () => {
  const pays = (pay_currency: string, actually_paid: number, outcome_amount: number) =>
    caller.getPaymentStatus.mockResolvedValue(
      apiPayment({ pay_currency, actually_paid, outcome_amount, price_amount: 20 })
    );
  const estimated = () => caller.getPriceEstimate.mock.calls.map(([input]) => input.currency_from);

  it.each([
    ['arcusdc', 20, 19.7, ['arcusdc', 'arcusdc']],
    ['btcb', 0.0004, 18.5, ['btcb', 'btcb', 'btc']],
    ['dogebsc', 400, 18.5, ['dogebsc', 'dogebsc', 'doge']],
    ['ethop', 0.035, 18.5, ['ethop', 'ethop', 'eth']],
  ])(
    'credits a %s deposit of %s settled at %s, valued from the list',
    async (currency, paid, outcome, asked) => {
      pays(currency, paid, outcome);

      await deliver(ipn());

      expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
      expect(grantBuzzPurchase).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 42, amount: Math.floor(outcome * 1000) })
      );
      expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
      // /estimate is asked first; the list answers only after it gives no rate.
      expect(estimated()).toEqual(asked);
    }
  );

  it.each([
    ['arcusdc', 20, 2000],
    ['btcb', 0.0004, 1800],
    ['dogebsc', 400, 1800],
    ['ethop', 0.035, 1800],
  ])('still holds a %s deposit of %s that NowPayments settled at %s', async (...row) => {
    pays(...row);

    await deliver(ipn());

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held', buzzCredited: null });
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'outcome_exceeds_paid' })
    );
  });

  it('keeps an already held deposit held through every sweep once its currency is listed', async () => {
    seed({ paymentId: ROW, userId: 42, status: 'held', payCurrency: 'dogebsc' });
    pays('dogebsc', 400, 18.5);

    await deliver(ipn());
    await retryFailedDeposits();
    await watchOpenDeposits();
    await reconcileDeposits({ paymentIds: [PAYMENT_ID] });

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held' });
  });

  // /estimate 429s arcusdc when the reconcile job fires its lookups together.
  const refused = (currency: string, status: number) => {
    const answer = caller.getPriceEstimate.getMockImplementation()!;
    caller.getPriceEstimate.mockImplementation(async (input) => {
      if (input.currency_from !== currency) return answer(input);
      throw Object.assign(new Error(`NowPayments /estimate unavailable (HTTP ${status})`), {
        status,
      });
    });
  };

  it.each([
    ['arcusdc', 429, 20, 19.7, ['arcusdc']],
    ['arcusdc', 403, 20, 19.7, ['arcusdc']],
    ['btcb', 429, 0.0004, 18.5, ['btcb', 'btc']],
    ['dogebsc', 429, 400, 18.5, ['dogebsc', 'doge']],
    ['ethop', 429, 0.035, 18.5, ['ethop', 'eth']],
  ])(
    'credits a %s deposit from the list when /estimate refuses it with HTTP %s',
    async (currency, status, paid, outcome, asked) => {
      pays(currency, paid, outcome);
      refused(currency, status);

      await deliver(ipn());

      expect(grantBuzzPurchase).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 42, amount: Math.floor(outcome * 1000) })
      );
      expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
      expect(estimated()).toEqual(asked);
    }
  );

  // Only the listed currency's own refusal falls through. A refused stand-in rate (btc for btcb) is
  // not guessed: the deposit waits for the retry sweep, never a hold or a credit.
  it('leaves a btcb deposit to the retry sweep when /estimate refuses btc too', async () => {
    pays('btcb', 0.0004, 18.5);
    refused('btcb', 429);
    refused('btc', 429);

    await deliver(ipn());

    expect(estimated()).toEqual(['btcb', 'btc']);
    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'buzz_failed' });
  });

  it('still holds an arcusdc outcome far above what was paid when /estimate refuses it', async () => {
    pays('arcusdc', 20, 2000);
    refused('arcusdc', 429);

    await deliver(ipn());

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held', buzzCredited: null });
  });

  // The caller reads an /estimate 400 as no rate (null).
  const unpriced = (currency: string) => {
    const answer = caller.getPriceEstimate.getMockImplementation()!;
    caller.getPriceEstimate.mockImplementation(async (input) =>
      input.currency_from === currency ? null : answer(input)
    );
  };

  it.each(['pyusd', 'pyusdsol'])(
    'credits a %s deposit at 1 USD a unit when /estimate answers it 400',
    async (currency) => {
      pays(currency, 14.99, 14.59);
      unpriced(currency);

      await deliver(ipn());

      expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
      expect(grantBuzzPurchase).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 42, amount: Math.floor(14.59 * 1000) })
      );
      expect(deposits.get(ROW)).toMatchObject({ status: 'finished' });
      expect(estimated()).toEqual([currency, currency]);
    }
  );

  it('still holds a pyusd outcome far above what was paid when /estimate answers it 400', async () => {
    pays('pyusd', 14.99, 1499);
    unpriced('pyusd');

    await deliver(ipn());

    expect(grantBuzzPurchase).not.toHaveBeenCalled();
    expect(deposits.get(ROW)).toMatchObject({ status: 'held', buzzCredited: null });
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'outcome_exceeds_paid' })
    );
  });

  it('values a listed currency at the rate /estimate gives when it gives one', async () => {
    // At this rate 0.0004 btcb is worth $4, so an $18.50 outcome is inflated; at BTC's it is not.
    USD_PER_UNIT.btcb = 10_000;
    try {
      pays('btcb', 0.0004, 18.5);

      await deliver(ipn());

      expect(estimated()).toEqual(['btcb']);
      expect(grantBuzzPurchase).not.toHaveBeenCalled();
      expect(deposits.get(ROW)).toMatchObject({ status: 'held' });
    } finally {
      delete USD_PER_UNIT.btcb;
    }
  });

  // The deposits #12408 failed sit in `failed` once the retry sweep gave up: the late paths credit them.
  describe('a failed arcusdc deposit, paid, with no hand grant', () => {
    beforeEach(() => {
      seed({
        paymentId: ROW,
        userId: 42,
        status: 'failed',
        payCurrency: 'arcusdc',
        payAmount: 20,
        retryCount: 72,
      });
      pays('arcusdc', 20, 19.7);
    });
    const reconcile = () => reconcileDeposits({ paymentIds: [PAYMENT_ID] });

    it('is credited by the reconcile job while /estimate answers it 429', async () => {
      refused('arcusdc', 429);

      await reconcile();

      expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
      expect(deposits.get(ROW)).toMatchObject({ status: 'finished', buzzCredited: 19_700 });
    });

    it.each([
      ['the daily open-deposit sweep', [watchOpenDeposits]],
      ['the reconcile job', [reconcile]],
      ['the reconcile job, then the daily sweep', [reconcile, watchOpenDeposits]],
      ['the daily sweep, then the reconcile job', [watchOpenDeposits, reconcile]],
    ])('is credited once by %s', async (_, runs) => {
      for (const run of runs) await run();

      expect(grantBuzzPurchase).toHaveBeenCalledTimes(1);
      expect(grantedIds).toEqual(new Set([`np-deposit-${PAYMENT_ID}`]));
      expect(deposits.get(ROW)).toMatchObject({ status: 'finished', buzzCredited: 19_700 });
    });

    // Both jobs reach the grant, and the Buzz service dedupes by external id, so the ledger holds one entry.
    it('is credited once when the reconcile job and the daily sweep overlap', async () => {
      await Promise.all([reconcile(), watchOpenDeposits()]);

      expect(grantedIds).toEqual(new Set([`np-deposit-${PAYMENT_ID}`]));
      expect(deposits.get(ROW)).toMatchObject({ status: 'finished', buzzCredited: 19_700 });
    });
  });
});
