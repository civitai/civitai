import { createJob } from './job';
import { dbRead, dbWrite } from '~/server/db/client';
import nowpaymentsCaller from '~/server/http/nowpayments/nowpayments.caller';
import { stuckCryptoDepositUserEmail } from '~/server/email/templates/stuckCryptoDepositUser.email';
import {
  stuckCryptoDepositDigestEmail,
  type StuckCryptoDepositDigestItem,
} from '~/server/email/templates/stuckCryptoDepositDigest.email';
import { logToAxiom } from '~/server/logging/client';
import { UNVERIFIED_DEPOSIT_STATUSES } from '~/server/common/chain-config';
import { env } from '~/env/server';
import dayjs from '~/shared/utils/dayjs';

const DIGEST_TO = 'hello@civitai.com';

type NpPayment = Awaited<ReturnType<typeof nowpaymentsCaller.getPaymentStatus>>;

// A paid deposit that ended `failed` splits by outcome_amount — whether NP was
// able to quote a USDC conversion. It is NOT compared to the order value: this
// is a wallet-style deposit, so the amount sent is arbitrary.
//   - null/0, or any cbBTC => Category 3: unsupported/wrapped coin. NP can't convert,
//               only refunds, and requires the account holder to request it. We
//               auto-email the USER a self-service packet.
//   - present => Category 2: convertible wrong-network (USDT-BSC -> USDC-Base).
//               NP quoted a conversion but didn't settle. The signal is fuzzier,
//               so we collect these into one digest to the support team to review
//               and forward to NP, rather than emailing NP directly.
// On a failed payment outcome_amount is NP's quote, not what arrived, so the digest
// values each row from actually_paid at market price instead, and drops dust.
const isFailedPaid = (p: NonNullable<NpPayment>) =>
  p.payment_status === 'failed' && Number(p.actually_paid) > 0;

// NP can only refund cbBTC, never convert it, yet still quotes an outcome on some
// failed cbBTC payments; that quote must not send the customer's refund packet to
// the support digest instead.
const route = (p: NonNullable<NpPayment>): 'user' | 'nowpayments' =>
  p.pay_currency.toLowerCase().startsWith('cbbtc') || (Number(p.outcome_amount) || 0) <= 0
    ? 'user'
    : 'nowpayments';

const DUST_USD = 1;

// Priced per currency from 1 unit, not per payment: NP /estimate errors below its
// per-currency minimum amount, which most dust is under, and would leave it unpriced.
const usdUnitPrice = async (
  np: StuckDepositDeps['nowpayments'],
  currency: string,
  cache: Map<string, number | null>
) => {
  const key = currency.toLowerCase();
  if (cache.has(key)) return cache.get(key) ?? null;
  let price: number | null = null;
  try {
    const estimate = await np.getPriceEstimate({
      amount: 1,
      currency_from: key,
      currency_to: 'usd',
    });
    const n = Number(estimate?.estimated_amount);
    price = Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    price = null;
  }
  cache.set(key, price);
  return price;
};

export type StuckDepositDeps = {
  nowpayments: Pick<typeof nowpaymentsCaller, 'getPaymentStatus' | 'getPriceEstimate'>;
  sendDigest: typeof stuckCryptoDepositDigestEmail.send;
  sendUserEmail: typeof stuckCryptoDepositUserEmail.send;
};

const defaultDeps: StuckDepositDeps = {
  nowpayments: nowpaymentsCaller,
  sendDigest: (data) => stuckCryptoDepositDigestEmail.send(data),
  sendUserEmail: (data) => stuckCryptoDepositUserEmail.send(data),
};

export const notifyStuckCryptoDeposits = async (deps: StuckDepositDeps = defaultDeps) => {
  const supportEmail = env.NOWPAYMENTS_SUPPORT_EMAIL;

  // Unresolved local rows we haven't notified about yet. The migration stamped
  // the existing backlog, so this is go-forward only. Bounded to 14d because a
  // deposit that hasn't settled by then won't.
  const candidates = await dbRead.cryptoDeposit.findMany({
    where: {
      status: { notIn: ['finished', 'held', 'hand_paid', ...UNVERIFIED_DEPOSIT_STATUSES] },
      stuckNotifiedAt: null,
      createdAt: { gte: dayjs.utc().subtract(14, 'day').toDate() },
    },
    select: {
      paymentId: true,
      userId: true,
      paidFiat: true,
      user: { select: { email: true, username: true } },
    },
  });

  if (candidates.length === 0) return { candidates: 0, stuck: 0, emailedUser: 0, digestSent: 0 };

  let stuck = 0;
  let emailedUser = 0;
  let skippedNoConfig = 0;
  let skippedNoEmail = 0;
  const priceCache = new Map<string, number | null>();
  // Cat 2 rows worth under DUST_USD: left out of the digest, never emailed to the
  // user, and stamped with the digest so they are not re-priced every day.
  const dust: {
    paymentId: bigint;
    actuallyPaid: number;
    payCurrency: string;
    usdValue: number;
  }[] = [];
  // Cat 2, collected for the support digest and stamped only once it sends.
  const digestItems: StuckCryptoDepositDigestItem[] = [];
  const digestPaymentIds: bigint[] = [];

  for (const deposit of candidates) {
    const paymentId = deposit.paymentId.toString();
    const payment = await deps.nowpayments.getPaymentStatus(paymentId);
    if (!payment || !isFailedPaid(payment)) continue;
    stuck++;

    // supportEmail gates the feature and is the NP address referenced in both
    // the user email and the support digest.
    if (!supportEmail) {
      skippedNoConfig++;
      continue;
    }

    const payAmount = payment.actually_paid != null ? Number(payment.actually_paid) : null;

    if (route(payment) === 'nowpayments') {
      const unitPrice = await usdUnitPrice(deps.nowpayments, payment.pay_currency, priceCache);
      const usdValue = unitPrice != null && payAmount != null ? payAmount * unitPrice : null;
      // NP's own fiat value of what arrived (from the IPN) can only veto dust: a wrong-network
      // row whose actually_paid is not in pay_currency units must not be silenced.
      const npSaysDust = deposit.paidFiat == null || deposit.paidFiat < DUST_USD;
      if (usdValue != null && usdValue < DUST_USD && npSaysDust) {
        dust.push({
          paymentId: deposit.paymentId,
          actuallyPaid: payAmount ?? 0,
          payCurrency: payment.pay_currency,
          usdValue,
        });
        continue;
      }
      digestItems.push({
        paymentId,
        username: deposit.user?.username ?? 'unknown',
        userId: deposit.userId,
        payCurrency: payment.pay_currency,
        payAmount,
        payAddress: payment.pay_address,
        payinHash: payment.payin_hash,
        network: payment.network,
        usdValue,
      });
      digestPaymentIds.push(deposit.paymentId);
      continue;
    }

    // Cat 3 — auto-email the user their self-service refund packet.
    const userEmail = deposit.user?.email;
    if (!userEmail) {
      // Nobody can be emailed, so Support gets it instead of it ageing out of the 14d window unseen.
      skippedNoEmail++;
      const unitPrice = await usdUnitPrice(deps.nowpayments, payment.pay_currency, priceCache);
      digestItems.push({
        paymentId,
        username: deposit.user?.username ?? 'unknown',
        userId: deposit.userId,
        payCurrency: payment.pay_currency,
        payAmount,
        payAddress: payment.pay_address,
        payinHash: payment.payin_hash,
        network: payment.network,
        usdValue: unitPrice != null && payAmount != null ? payAmount * unitPrice : null,
        note: 'no email on file, so the customer was not sent the refund steps',
      });
      digestPaymentIds.push(deposit.paymentId);
      continue;
    }

    try {
      await deps.sendUserEmail({
        userEmail,
        npSupportEmail: supportEmail,
        username: deposit.user?.username ?? 'there',
        paymentId,
        payCurrency: payment.pay_currency,
        payAmount,
        payAddress: payment.pay_address,
        payinHash: payment.payin_hash,
        network: payment.network,
      });
      await dbWrite.cryptoDeposit.update({
        where: { paymentId: deposit.paymentId },
        data: { stuckNotifiedAt: new Date() },
      });
      emailedUser++;
    } catch (e) {
      logToAxiom({
        name: 'notify-stuck-crypto-deposits-job',
        type: 'error',
        message: 'Failed to email user about stuck deposit',
        paymentId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // Cat 2 — one digest to the support team to validate + forward to NP. Listed and
  // dust rows are stamped after it sends (dust alone needs no send), so a send
  // failure re-lists them next run.
  let digestSent = 0;
  let skippedDust = 0;
  if ((digestItems.length || dust.length) && supportEmail) {
    try {
      if (digestItems.length) {
        await deps.sendDigest({
          to: DIGEST_TO,
          npSupportEmail: supportEmail,
          items: digestItems,
        });
      }
      await dbWrite.cryptoDeposit.updateMany({
        where: { paymentId: { in: [...digestPaymentIds, ...dust.map((d) => d.paymentId)] } },
        data: { stuckNotifiedAt: new Date() },
      });
      digestSent = digestItems.length;
      skippedDust = dust.length;
      for (const d of dust) {
        logToAxiom({
          name: 'notify-stuck-crypto-deposits-job',
          type: 'info',
          message: 'Left dust deposit out of the support digest',
          paymentId: d.paymentId.toString(),
          payload: {
            actuallyPaid: d.actuallyPaid,
            payCurrency: d.payCurrency,
            usdValue: d.usdValue,
          },
        });
      }
    } catch (e) {
      logToAxiom({
        name: 'notify-stuck-crypto-deposits-job',
        type: 'error',
        message: 'Failed to send Cat 2 support digest',
        count: digestItems.length,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  logToAxiom({
    name: 'notify-stuck-crypto-deposits-job',
    type: 'info',
    message: `Stuck-deposit notifier: ${emailedUser} user emails, ${digestSent} in support digest, ${stuck} stuck, ${candidates.length} scanned`,
    candidates: candidates.length,
    stuck,
    emailedUser,
    digestSent,
    skippedNoEmail,
    skippedNoConfig,
    supportEmailConfigured: !!supportEmail,
    payload: { skippedDust },
  });

  return {
    candidates: candidates.length,
    stuck,
    emailedUser,
    digestSent,
    skippedDust,
    skippedNoEmail,
    skippedNoConfig,
  };
};

export const notifyStuckCryptoDepositsJob = createJob(
  'notify-stuck-crypto-deposits',
  '0 14 * * *', // Daily
  () => notifyStuckCryptoDeposits(),
  {
    lockExpiration: 10 * 60,
  }
);
