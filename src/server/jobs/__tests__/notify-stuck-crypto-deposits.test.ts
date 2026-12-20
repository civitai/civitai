import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import {
  stuckCryptoDepositDigestEmail,
  type StuckCryptoDepositDigestData,
} from '~/server/email/templates/stuckCryptoDepositDigest.email';
import {
  notifyStuckCryptoDeposits,
  type StuckDepositDeps,
} from '~/server/jobs/notify-stuck-crypto-deposits';

// Six rows from a real digest.
const REAL_DIGEST = [
  { id: 1, currency: 'eth', paid: 0.00006405, outcome: 53089.96, network: 'eth' },
  { id: 2, currency: 'eth', paid: 0.00014, outcome: 34888.76, network: 'eth' },
  { id: 3, currency: 'ethop', paid: 4e-8, outcome: 44412.98, network: 'op' },
  { id: 4, currency: 'usdcarc', paid: 1.139943, outcome: 19.6, network: 'arc' },
  { id: 5, currency: 'usdttrc20', paid: 3, outcome: 16.18, network: 'trx' },
  { id: 6, currency: 'usdcop', paid: 0.000091, outcome: 19.19, network: 'op' },
];
// A currency NP cannot price: the row stays, with only the amount paid.
const NO_PRICE = { id: 7, currency: 'obscurecoin', paid: 250, outcome: 9.5, network: 'obs' };

const USD_PER_UNIT: Record<string, number> = {
  eth: 3000,
  ethop: 3000,
  usdcarc: 1,
  usdttrc20: 1,
  usdcop: 1,
};
// NP /estimate refuses amounts below its minimum, as it does for real dust.
const NP_MIN_ESTIMATE = 0.001;

type Row = (typeof REAL_DIGEST)[number];
const paymentId = (r: Row) => 5_000_000_000 + r.id;

const getPaymentStatus = vi.fn();
const getPriceEstimate = vi.fn();
const sendDigest = vi.fn();
const sendUserEmail = vi.fn();
const deps = {
  nowpayments: { getPaymentStatus, getPriceEstimate },
  sendDigest,
  sendUserEmail,
} as unknown as StuckDepositDeps;

const seed = (rows: Row[], paidFiat: Record<number, number> = {}) => {
  dbMock.dbRead.cryptoDeposit.findMany.mockResolvedValue(
    rows.map((r) => ({
      paymentId: BigInt(paymentId(r)),
      userId: 100 + r.id,
      paidFiat: paidFiat[r.id] ?? null,
      user: { email: `u${r.id}@example.com`, username: `user${r.id}` },
    })) as never
  );
  getPaymentStatus.mockImplementation(async (id: string) => {
    const r = rows.find((row) => String(paymentId(row)) === id);
    return r
      ? {
          payment_id: paymentId(r),
          payment_status: 'failed',
          pay_currency: r.currency,
          actually_paid: r.paid,
          outcome_amount: r.outcome,
          pay_address: `addr-${r.id}`,
          payin_hash: `hash-${r.id}`,
          network: r.network,
        }
      : null;
  });
};

const stampedIds = () =>
  (
    dbMock.dbWrite.cryptoDeposit.updateMany.mock.calls[0] as unknown as [
      { where: { paymentId: { in: bigint[] } } }
    ]
  )[0].where.paymentId.in
    .map(Number)
    .sort();
const digestData = () => (sendDigest.mock.calls[0] as [StuckCryptoDepositDigestData])[0];

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.cryptoDeposit.updateMany.mockResolvedValue({ count: 0 } as never);
  sendDigest.mockReset().mockResolvedValue(undefined);
  sendUserEmail.mockReset().mockResolvedValue(undefined);
  setEnv({ NOWPAYMENTS_SUPPORT_EMAIL: 'np-support@example.com' });
  getPriceEstimate
    .mockReset()
    .mockImplementation(
      async ({ amount, currency_from }: { amount: number; currency_from: string }) => {
        if (amount < NP_MIN_ESTIMATE) throw new Error('400 amountFrom is too small');
        const unit = USD_PER_UNIT[currency_from];
        if (unit == null) return null;
        return {
          currency_from,
          currency_to: 'usd',
          amount_from: amount,
          estimated_amount: amount * unit,
        };
      }
    );
});

describe('notify-stuck-crypto-deposits digest valuation', () => {
  it('lists only rows worth $1+ at market price, valued from what was actually paid', async () => {
    seed([...REAL_DIGEST, NO_PRICE]);

    const result = await notifyStuckCryptoDeposits(deps);

    expect(sendDigest).toHaveBeenCalledTimes(1);
    expect(
      digestData().items.map((i) => [
        i.paymentId,
        i.usdValue == null ? null : Number(i.usdValue.toFixed(2)),
      ])
    ).toEqual([
      [String(paymentId(REAL_DIGEST[3])), 1.14],
      [String(paymentId(REAL_DIGEST[4])), 3],
      [String(paymentId(NO_PRICE)), null],
    ]);
    expect(result).toMatchObject({ digestSent: 3, skippedDust: 4 });
  });

  it('never prints the NP quote as money received', async () => {
    seed([...REAL_DIGEST, NO_PRICE]);

    await notifyStuckCryptoDeposits(deps);

    const text = stuckCryptoDepositDigestEmail.getText(digestData());
    expect(text).toContain('1.139943 USDCARC on arc | value ~$1.14 |');
    expect(text).toContain('3 USDTTRC20 on trx | value ~$3.00 |');
    expect(text).toContain('250 OBSCURECOIN on obs | value - |');
    for (const r of [...REAL_DIGEST, NO_PRICE]) expect(text).not.toContain(String(r.outcome));
  });

  it('keeps dust out of the user refund email and stamps it with the digest', async () => {
    seed([...REAL_DIGEST, NO_PRICE]);

    await notifyStuckCryptoDeposits(deps);

    expect(sendUserEmail).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.cryptoDeposit.updateMany).toHaveBeenCalledTimes(1);
    expect(stampedIds()).toEqual([...REAL_DIGEST, NO_PRICE].map(paymentId).sort());
  });

  it('stamps dust on its own when nothing reaches the digest', async () => {
    const dustOnly = [REAL_DIGEST[0], REAL_DIGEST[2]];
    seed(dustOnly);

    const result = await notifyStuckCryptoDeposits(deps);

    expect(sendDigest).not.toHaveBeenCalled();
    expect(sendUserEmail).not.toHaveBeenCalled();
    expect(stampedIds()).toEqual(dustOnly.map(paymentId).sort());
    expect(result).toMatchObject({ digestSent: 0, skippedDust: 2 });
  });

  it('leaves dust unstamped when the digest fails to send, so it is retried', async () => {
    seed([...REAL_DIGEST]);
    sendDigest.mockRejectedValueOnce(new Error('smtp down'));

    const result = await notifyStuckCryptoDeposits(deps);

    expect(dbMock.dbWrite.cryptoDeposit.updateMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ digestSent: 0, skippedDust: 0 });
  });

  it('lists a row priced as dust when NowPayments valued what arrived at $1+', async () => {
    seed([REAL_DIGEST[0], REAL_DIGEST[1]], { [REAL_DIGEST[0].id]: 25 });

    const result = await notifyStuckCryptoDeposits(deps);

    expect(digestData().items.map((i) => i.paymentId)).toEqual([String(paymentId(REAL_DIGEST[0]))]);
    expect(result).toMatchObject({ digestSent: 1, skippedDust: 1 });
  });

  it('keeps a row unpriced, never dust, when its price lookup throws', async () => {
    const tiny = [REAL_DIGEST[0], REAL_DIGEST[1]];
    seed(tiny);
    getPriceEstimate.mockRejectedValue(new Error('socket hang up'));

    const result = await notifyStuckCryptoDeposits(deps);

    expect(digestData().items.map((i) => [i.paymentId, i.usdValue])).toEqual(
      tiny.map((r) => [String(paymentId(r)), null])
    );
    expect(result).toMatchObject({ digestSent: 2, skippedDust: 0 });
  });

  it('prices each currency once per run', async () => {
    seed([...REAL_DIGEST, NO_PRICE]);

    await notifyStuckCryptoDeposits(deps);

    const priced = getPriceEstimate.mock.calls.map(
      (c) => (c as [{ currency_from: string }])[0].currency_from
    );
    expect(priced.sort()).toEqual([
      'eth',
      'ethop',
      'obscurecoin',
      'usdcarc',
      'usdcop',
      'usdttrc20',
    ]);
  });
});

describe('notify-stuck-crypto-deposits cbBTC routing', () => {
  // NP can only refund cbBTC, so its quoted outcome must not divert the customer's
  // refund email into the support digest.
  const CBBTC = [
    { id: 11, currency: 'cbbtcerc20', paid: 0.002, outcome: 50000, network: 'eth' },
    { id: 12, currency: 'cbbtcbase', paid: 0.0000001, outcome: 3.5, network: 'base' },
  ];

  it('emails the customer for a failed cbBTC deposit whatever its outcome or value', async () => {
    seed([...CBBTC, REAL_DIGEST[4]]);

    const result = await notifyStuckCryptoDeposits(deps);

    expect(
      sendUserEmail.mock.calls.map((c) => (c as [{ paymentId: string }])[0].paymentId)
    ).toEqual(CBBTC.map((r) => String(paymentId(r))));
    expect(digestData().items.map((i) => i.paymentId)).toEqual([String(paymentId(REAL_DIGEST[4]))]);
    expect(dbMock.dbWrite.cryptoDeposit.update).toHaveBeenCalledTimes(CBBTC.length);
    expect(result).toMatchObject({ emailedUser: 2, digestSent: 1, skippedDust: 0 });
  });
});

describe('notify-stuck-crypto-deposits owner with no email', () => {
  it('lists the deposit in the support digest, marked, and stamps it', async () => {
    const row = { id: 21, currency: 'cbbtcbase', paid: 0.002, outcome: 0, network: 'base' };
    seed([row]);
    dbMock.dbRead.cryptoDeposit.findMany.mockResolvedValue([
      {
        paymentId: BigInt(paymentId(row)),
        userId: 121,
        paidFiat: null,
        user: { email: null, username: 'user21' },
      },
    ] as never);

    const result = await notifyStuckCryptoDeposits(deps);

    expect(sendUserEmail).not.toHaveBeenCalled();
    expect(digestData().items.map((i) => i.paymentId)).toEqual([String(paymentId(row))]);
    const text = stuckCryptoDepositDigestEmail.getText(digestData());
    expect(text).toContain('no email on file, so the customer was not sent the refund steps');
    expect(text).toContain('please reach the customer another way');
    expect(stampedIds()).toEqual([paymentId(row)]);
    expect(result).toMatchObject({ skippedNoEmail: 1, digestSent: 1 });
  });
});
