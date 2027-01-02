import { env } from '~/env/server';
import { logToAxiom } from '../logging/client';
import {
  getMultipliersForUser,
  getTransactionByExternalId,
  grantBuzzPurchase,
} from './buzz.service';
import nowpaymentsCaller from '~/server/http/nowpayments/nowpayments.caller';
import type { NOWPayments } from '~/server/http/nowpayments/nowpayments.schema';
import { dbRead, dbWrite } from '~/server/db/client';
import { dbKV } from '~/server/db/db-helpers';
import { withDistributedLock } from '~/server/utils/distributed-lock';
import type { ManualCreditMatch } from '~/server/services/nowpayments-manual-credit';
import {
  assessLateDeposit,
  getDepositAddressOwners,
  isLateDeposit,
  type LateProgress,
  listLateDeposits,
  readLateDepositRecord,
  readLateDepositRules,
  readLateProgress,
  readMemberAsked,
  readRefusedDeposits,
  saveLateProgress,
  saveMemberAsked,
  settledState,
  WATCH_CREDIT_OK_KEY,
  WATCH_PAYMENT_IDS_KEY,
} from '~/server/services/nowpayments-late-deposits';
import {
  decideDepositCredit,
  HAND_PAID,
  HELD,
  type HeldReason,
  LATE_FINISH_STATUSES,
  manualPayinCreditExternalId,
  userIdFromOrderId,
} from '~/server/services/nowpayments-settle-decision';

import { signalClient } from '~/utils/signal-client';
import { SignalMessages, NotificationCategory } from '~/server/common/enums';
import { createNotification } from '~/server/services/notification.service';
import type { RedisKeyTemplateCache } from '~/server/redis/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { CacheTTL } from '~/server/common/constants';
import { fetchThroughCache } from '~/server/utils/cache-helpers';
import { createTtlMemo } from '~/server/utils/ttl-memoize';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import dayjs from '~/shared/utils/dayjs';
import {
  getChainConfig,
  getChainForNetworkWithFallback,
  isDepositComplete,
  outcomeAmountToBuzz,
  OPEN_DEPOSIT_DIGEST_AFTER_DAYS,
  OPEN_DEPOSIT_STATUSES,
  UNVERIFIED_DEPOSIT_STATUSES,
} from '~/server/common/chain-config';
import { checkCreditedDepositsInLedger } from '~/server/services/nowpayments-ledger-watch';
import type {
  LateDepositDigest,
  LateDepositReason,
  LedgerCheckReport,
  ListedPaymentDigestItem,
  ListedPaymentState,
  OpenDepositDigestItem,
} from '~/server/email/templates/openCryptoDepositDigest.email';

/** IPN callback URL — configurable for dev (webhook.site) vs prod */
const getIpnCallbackUrl = () =>
  env.NOWPAYMENTS_IPN_URL ?? `${env.NEXTAUTH_URL}/api/webhooks/nowpayments`;

// App Blocks revenue-share attribution is NOT wired for NOWPayments.
//
// Why: NOWPayments identifies deposits via `order_id: user:{userId}` —
// the deposit address is shared (one address per user, not per
// purchase) and there's no per-transaction metadata bag. We can't
// carry attribution from the block iframe through to the deposit
// webhook without one of:
//
//   1. A new `block_buzz_purchase_sessions` table keyed by (userId,
//      currency, network) that records "the next deposit from this
//      user on this rail attributes to app X" — race-prone if the
//      user has multiple block tabs open.
//   2. Per-purchase fresh order IDs embedded with attribution
//      (`user:{userId}:app:{appId}:...`). Requires the deposit-address
//      flow to mint a new address per purchase; today addresses are
//      shared across the user's lifetime.
//
// Both are out of scope for v1. Crypto-deposit buzz purchases will
// credit buzz as normal but write no attribution row — publishers
// don't earn share on those purchases. Captured in the handoff doc
// for follow-up. If we later need it, the right move is option 2
// (per-purchase addresses) — it's the only attribution-safe shape.

const log = async (data: MixedObject) => {
  logToAxiom({ name: 'nowpayments-service', type: 'error', ...data });
};

export { manualPayinCreditExternalId };

/** Support monitors this exact message for deposits a staff hand grant already paid. */
const DEPOSIT_HELD_MESSAGE = 'Deposit held: a hand grant cites this payment';


/**
 * NowPayments' outcome may exceed the USD value of what was paid by this much before a deposit is
 * held. The invoice price is no ceiling: a deposit address takes any amount. Real deposits settle
 * a little under the value paid (fees), and the slack covers the rate moving before a late credit.
 */
const OUTCOME_MAX_RATIO_TO_PAID = 1.5;
const OUTCOME_SLACK_USD = 5;
const DEPOSIT_OUTCOME_HELD_MESSAGE = 'Deposit held: outcome out of line with the amount paid';
const DEPOSIT_NO_RATE_HELD_MESSAGE =
  'Deposit held: NowPayments has no USD rate for the currency paid';

/**
 * Currencies NowPayments takes but /estimate cannot always price, keyed by the pay_currency code it
 * sends. Consulted only when /estimate gives no rate (or refuses short of a 5xx), never over a rate
 * it gives. Adding a currency does not release deposits already held as paid_rate_unknown: nothing
 * automatic moves a held row. A moderator credits each through the nowpayments/credit-deposit route.
 */
const UNPRICED_CURRENCY_RATES: Record<string, { usd: number } | { priceAs: string }> = {
  arcusdc: { usd: 1 }, // USDC on Arc
  btcb: { priceAs: 'btc' }, // Bitcoin on BNB Chain
  dogebsc: { priceAs: 'doge' }, // Dogecoin on BNB Chain
  ethop: { priceAs: 'eth' }, // Ether on Optimism
  pyusd: { usd: 1 }, // PayPal USD on Ethereum
  pyusdsol: { usd: 1 }, // PayPal USD on Solana
};

/**
 * Values what was paid in USD at NowPayments' rate and holds an outcome far above it, or a payment
 * with nothing to value or no rate to value it at. Outcomes settle in USDC, which
 * outcomeAmountToBuzz already counts as USD. Throws when NowPayments is unavailable (on a listed
 * currency's own lookup, only a 5xx or no answer), so the credit fails and the retry sweep tries again.
 */
export const checkDepositOutcome = async (
  event: NOWPayments.WebhookEvent
): Promise<
  | { ok: true; paidUsd: number }
  | {
      ok: false;
      reason: 'outcome_exceeds_paid' | 'paid_value_unknown' | 'paid_rate_unknown';
      paidUsd: number | null;
    }
> => {
  const paid = event.actually_paid;
  if (!paid || paid <= 0 || !event.pay_currency)
    return { ok: false, reason: 'paid_value_unknown', paidUsd: null };
  const usdPerUnit = async (currency: string, amount: number) => {
    const estimate = await nowpaymentsCaller.getPriceEstimate({
      amount,
      currency_from: currency,
      currency_to: 'usd',
    });
    const usd = Number(estimate?.estimated_amount);
    return Number.isFinite(usd) && usd > 0 ? usd / amount : null;
  };
  // NP /estimate errors below a per-currency minimum amount: dust is under it, and so is 1 unit
  // of a low-value coin. One of the two clears it.
  const estimateUnitUsd = async (currency: string) =>
    (await usdPerUnit(currency, paid)) ?? (paid !== 1 ? await usdPerUnit(currency, 1) : null);
  const listed = UNPRICED_CURRENCY_RATES[event.pay_currency.toLowerCase()];
  // For a listed currency, an HTTP refusal short of a 5xx (429, 401, 403, 408) reads as no rate:
  // /estimate 429s arcusdc under the reconcile job's burst of lookups.
  let unitUsd = await estimateUnitUsd(event.pay_currency).catch((e: unknown) => {
    const status = (e as { status?: unknown } | null)?.status;
    if (listed && typeof status === 'number' && status < 500) return null;
    throw e;
  });
  if (!unitUsd && listed)
    unitUsd = 'usd' in listed ? listed.usd : await estimateUnitUsd(listed.priceAs);
  if (!unitUsd) return { ok: false, reason: 'paid_rate_unknown', paidUsd: null };
  const paidUsd = paid * unitUsd;
  if ((event.outcome_amount ?? 0) > paidUsd * OUTCOME_MAX_RATIO_TO_PAID + OUTCOME_SLACK_USD)
    return { ok: false, reason: 'outcome_exceeds_paid', paidUsd };
  return { ok: true, paidUsd };
};

// The IPN body carries no payin_hash, so an IPN-driven event costs one status lookup. A null on
// the event is not trusted as "no hash": the status response is the authority.
const resolvePayinHash = async (paymentId: number, event: NOWPayments.WebhookEvent) => {
  if (event.payin_hash) return event.payin_hash;
  const payment = await nowpaymentsCaller.getPaymentStatus(paymentId);
  if (!payment) throw new Error(`Could not resolve payin_hash for payment ${paymentId}`);
  return payment.payin_hash ?? null;
};

/** Max number of concurrent requests when fetching min amounts for currencies */
const MAX_CONCURRENT_MIN_AMOUNT_REQUESTS = 10;

/**
 * Chains a deposit address may be created for: the static configs, plus every chain the supported
 * currency list maps a NowPayments network to (so a newly enabled currency still works without a
 * code change). Anything else is refused before it can take a lock or create a payment.
 */
export const isSupportedDepositChain = async (chain: string) => {
  if (getChainConfig(chain)) return true;
  const groups = await getSupportedCurrencies();
  return groups.some((group) => group.networks.some((network) => network.chain === chain));
};

export const getDepositAddress = async (userId: number, chain = 'evm') => {
  if (!(await isSupportedDepositChain(chain))) throwBadRequestError('Unsupported deposit chain');

  // Use explicit config if available, otherwise fall back to chain name as targetCurrency
  const config = getChainConfig(chain) ?? {
    chain,
    displayName: chain.toUpperCase(),
    networks: [chain],
    targetCurrency: chain,
  };

  // Check if wallet already exists before acquiring lock
  const existing = await dbRead.cryptoWallet.findUnique({
    where: { userId_chain: { userId, chain } },
  });
  if (existing?.wallet) {
    return {
      address: existing.wallet,
      paymentId: existing.smartAccount ? Number(existing.smartAccount) : null,
      chain,
    };
  }

  const result = await withDistributedLock(
    { key: `crypto-deposit:create:${userId}:${chain}` },
    async () => {
      // Double-check inside lock
      const existingInLock = await dbRead.cryptoWallet.findUnique({
        where: { userId_chain: { userId, chain } },
      });
      if (existingInLock?.wallet) {
        return {
          address: existingInLock.wallet,
          paymentId: existingInLock.smartAccount ? Number(existingInLock.smartAccount) : null,
          chain,
        };
      }

      const payment = await nowpaymentsCaller.createPayment({
        price_amount: 20, // Must exceed min amount for all chains (USDTTRC20 requires ~$10)
        price_currency: 'usd',
        pay_currency: config.targetCurrency,
        order_id: `user:${userId}`,
        ipn_callback_url: getIpnCallbackUrl(),
      });

      if (!payment) {
        throw new Error('Failed to create deposit address via NowPayments');
      }

      await dbWrite.cryptoWallet.create({
        data: {
          userId,
          chain,
          wallet: payment.pay_address,
          smartAccount: String(payment.payment_id),
          payCurrency: config.targetCurrency,
        },
      });

      return {
        address: payment.pay_address,
        paymentId: payment.payment_id,
        chain,
      };
    }
  );

  if (!result) {
    throw new Error('Could not acquire lock to create deposit address. Please try again.');
  }

  return result;
};

export { userIdFromOrderId };

/** Nothing left to credit: credited already, paid by hand, or held because a hand grant paid it. */
export const isDepositCredited = async (paymentId: number) => {
  const row = await dbRead.cryptoDeposit.findUnique({
    where: { paymentId: BigInt(paymentId) },
    select: { status: true, buzzCredited: true },
  });
  return (
    (row?.status === 'finished' && row.buzzCredited != null) ||
    row?.status === HELD ||
    row?.status === HAND_PAID
  );
};

/** Hands a paid IPN NOWPayments could not confirm to the retry sweep, crediting nothing. */
export const recordUnverifiedDeposit = async (event: NOWPayments.WebhookEvent) => {
  const userId = userIdFromOrderId(event.order_id);
  if (!event.payment_id || !userId) return;
  const paymentId = BigInt(event.payment_id);

  await dbWrite.cryptoDeposit.upsert({
    where: { paymentId },
    create: { paymentId, userId, status: 'unverified', payCurrency: event.pay_currency ?? 'unknown' },
    update: {},
  });
  // A row NOWPayments already confirmed keeps its owner; the sweep picks it up from here. Run
  // after the upsert so a row another delivery created meanwhile is still handed over.
  await dbWrite.cryptoDeposit.updateMany({
    where: {
      paymentId,
      status: { in: [...OPEN_DEPOSIT_STATUSES, 'partially_paid'] },
    },
    data: { status: 'buzz_failed', retryCount: 0 },
  });
};

export const processDeposit = async (
  paymentId: number,
  webhookStatus: string,
  event: NOWPayments.WebhookEvent,
  /** A moderator crediting by hand; recorded on the ledger row. */
  actor?: { modUserId: number; ticketId?: string },
  { holdWhenUnsure = false }: { holdWhenUnsure?: boolean } = {}
) => {
  const userId = userIdFromOrderId(event.order_id);
  if (!userId) {
    await log({
      message: 'Invalid order_id in deposit',
      paymentId,
      orderId: event.order_id,
    });
    throw new Error('Invalid order_id');
  }

  // Determine chain from pay_address → wallet → chain lookup
  let chain: string | null = null;
  if (event.pay_address) {
    const wallet = await dbRead.cryptoWallet.findUnique({
      where: { wallet: event.pay_address },
    });
    chain = wallet?.chain ?? null;
    if (wallet?.userId && wallet.userId !== userId)
      await log({
        type: 'warning',
        message: 'Deposit order names a different member than the address owner',
        paymentId,
        userId,
        payload: { addressOwnerId: wallet.userId, status: webhookStatus },
      });
  }

  // Compute buzz amount for finished/partially_paid deposits
  let buzzAmount = 0;
  let bonusBuzz: number | null = null;
  let multiplierInt: number | null = null;
  let transactionId: string | undefined;
  let buzzGrantFailed = false;
  let held = false;
  let handPaid = false;
  let heldReason: HeldReason | undefined;
  let failure: string | undefined;
  // A late finish holds, rather than credits, when the hand-grant scan is unsure, and records what
  // the ledger already holds. Decided from the row, so every caller (webhook, sweeps, mod tools) agrees.
  let lateStatus: string | undefined;
  /** What the ledger already holds for this deposit when it was credited before (often by hand). */
  let ledgerAmount: number | undefined;

  if (isDepositComplete(webhookStatus)) {
    const prior = await dbWrite.cryptoDeposit.findUnique({
      where: { paymentId: BigInt(paymentId) },
      select: { status: true },
    });
    if (prior && LATE_FINISH_STATUSES.includes(prior.status)) lateStatus = prior.status;
    const outcomeAmount = event.outcome_amount;
    if (!outcomeAmount || outcomeAmount <= 0) {
      // NOWPayments can report a payment paid before its amount settles; the sweep retries it.
      buzzGrantFailed = true;
      failure = 'no outcome_amount';
      await log({
        message: 'Finished deposit with no outcome_amount',
        paymentId,
        event,
      });
    } else {
      buzzAmount = outcomeAmountToBuzz(outcomeAmount);

      // Capture multiplier info before granting buzz
      const { purchasesMultiplier } = await getMultipliersForUser(userId);
      if (purchasesMultiplier > 1) {
        multiplierInt = Math.round(purchasesMultiplier * 100);
        bonusBuzz = Math.floor(buzzAmount * purchasesMultiplier) - buzzAmount;
      }

      try {
        let possibleHandGrants: ManualCreditMatch[] = [];
        let unscanned: string[] = [];
        // Throwing here lands the deposit in buzz_failed, which the retry sweep picks up.
        const settle = async (): Promise<string | undefined> => {
          const payinHash = await resolvePayinHash(paymentId, event);
          const row = actor
            ? null
            : await dbWrite.cryptoDeposit.findUnique({
                where: { paymentId: BigInt(paymentId) },
                select: { status: true, createdAt: true },
              });
          const decision = await decideDepositCredit({
            paymentId,
            userId,
            payinHash,
            expectedBuzz: buzzAmount,
            paymentCreatedAt: event.created_at,
            row,
            lateStatus,
            holdWhenUnsure,
            byModerator: !!actor,
          });

          if (decision.decision === 'already_granted') {
            ledgerAmount = decision.ledgerAmount;
            if (decision.via === 'payin_hash') {
              bonusBuzz = null;
              multiplierInt = null;
              await log({
                type: 'info',
                message: 'Deposit already credited manually by payin hash; skipping grant',
                paymentId,
                userId,
                payinHash,
              });
            }
            if (decision.via === 'hand_paid') {
              handPaid = true;
              await log({
                type: 'info',
                message: 'Deposit already paid by hand; settled without a grant',
                paymentId,
                userId,
                matches: decision.matches.map((m) => `${m.ref} (${m.why})`),
              });
            }
            return 'already_granted';
          }

          if (decision.decision === 'held') {
            heldReason = decision.reason;
            if (decision.reason === 'hand_grant_covers')
              await log({
                type: 'warning',
                message: DEPOSIT_HELD_MESSAGE,
                paymentId,
                userId,
                matches: decision.matches.map((m) => `${m.ref} (${m.why})`),
              });
            else if (decision.reason === 'hand_paid_unreadable')
              await log({
                type: 'warning',
                message: 'Deposit held: a hand-paid top-up has an unreadable entityId',
                paymentId,
                userId,
                matches: decision.matches.map((m) => `${m.ref} (${m.why})`),
              });
            else if (decision.reason)
              await log({
                type: 'warning',
                message: 'Late deposit held: hand-grant scan inconclusive',
                paymentId,
                userId,
                reason: decision.reason,
                matches: decision.matches.map((m) => `${m.strength}:${m.ref} (${m.why})`),
                unscanned: decision.unscanned,
              });
            return HELD;
          }

          const outcomeCheck = await checkDepositOutcome(event);
          if (!outcomeCheck.ok) {
            heldReason = outcomeCheck.reason;
            await log({
              type: 'warning',
              message:
                outcomeCheck.reason === 'paid_rate_unknown'
                  ? DEPOSIT_NO_RATE_HELD_MESSAGE
                  : DEPOSIT_OUTCOME_HELD_MESSAGE,
              paymentId,
              userId,
              reason: outcomeCheck.reason,
              payload: {
                payCurrency: event.pay_currency,
                actuallyPaid: event.actually_paid,
                paidUsd: outcomeCheck.paidUsd,
                outcomeAmount,
              },
            });
            return HELD;
          }

          possibleHandGrants = decision.possible;
          unscanned = decision.unscanned;

          return grantBuzzPurchase({
            userId,
            amount: buzzAmount,
            externalTransactionId: `np-deposit-${paymentId}`,
            provider: 'nowpayments',
            paymentId: event.payment_id,
            ...(actor && { creditedBy: actor.modUserId, ticketId: actor.ticketId }),
          });
        };

        const result = actor
          ? { settled: await settle() }
          : await withDistributedLock(
              { key: `np-deposit:credit:${paymentId}`, ttl: 60, autoRenew: true, maxRetries: 0 },
              async () => ({ settled: await settle() })
            );
        if (!result)
          await log({
            message: 'Deposit credit already running; left to the retry sweep',
            paymentId,
          });
        if (result?.settled === HELD) {
          held = true;
          buzzAmount = 0;
          bonusBuzz = null;
          multiplierInt = null;
        } else if (handPaid) {
          transactionId = result?.settled;
          buzzAmount = 0;
          bonusBuzz = null;
          multiplierInt = null;
        } else {
          transactionId = result?.settled;
        }
        // A late finish is often one support already paid by hand, for an amount that need not match
        // NP's figure; support reconciles buzzCredited against the ledger, which includes any bonus.
        if (lateStatus && transactionId === 'already_granted' && ledgerAmount != null) {
          buzzAmount = ledgerAmount;
          bonusBuzz = null;
          multiplierInt = null;
        }

        if (transactionId && transactionId !== 'already_granted' && unscanned.length)
          await log({
            type: 'warning',
            message: 'Deposit credited: hand-grant scan incomplete',
            paymentId,
            userId,
            unscanned,
          });
        if (transactionId && transactionId !== 'already_granted' && possibleHandGrants.length)
          await log({
            type: 'warning',
            message: 'Deposit credited with possible hand grant',
            paymentId,
            userId,
            matches: possibleHandGrants.map((m) => `${m.strength}:${m.ref} (${m.why})`),
          });

        if (!transactionId && !held) {
          buzzGrantFailed = true;
          failure = result ? 'no transaction id' : 'credit already running';
          await log({
            message: 'Failed to create buzz transaction for deposit',
            paymentId,
            userId,
            buzzAmount,
          });
        }
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        // 409 duplicate = already granted by another path (webhook/reconciliation race)
        if (errMsg.includes('conflict with the transaction')) {
          transactionId = 'already_granted';
        } else {
          buzzGrantFailed = true;
          failure = errMsg;
          await log({
            message: 'Buzz grant failed for deposit',
            paymentId,
            userId,
            buzzAmount,
            error: errMsg,
          });
        }
      }

      // Referral kickback — pay the referrer 10% Blue Buzz on the buzz the
      // referee just bought. Mirrors the Stripe payment_intent.succeeded path.
      // Idempotent on (kind, sourceEventId), so reconciliation reruns and
      // webhook retries can't double-grant. Fire-and-forget so a referral DB
      // hiccup never holds up confirming the deposit.
      if (!buzzGrantFailed && transactionId && transactionId !== 'already_granted') {
        const { recordBuzzPurchaseKickback } = await import(
          '~/server/services/referral.service'
        );
        await recordBuzzPurchaseKickback({
          refereeId: userId,
          buzzAmount,
          sourceEventId: `np-deposit-${paymentId}`,
          payment: {
            paymentProvider: 'NowPayments',
          },
        }).catch(async (err) => {
          await log({
            message: 'Referral kickback failed for nowpayments deposit',
            paymentId,
            userId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
  }

  // Determine the deposit status with ordering enforcement:
  // confirming → finished | buzz_failed — never move backward
  let depositStatus: string;
  if (buzzGrantFailed) {
    // A late row stays put for the late sweep: the retry sweep would credit it without failing closed.
    depositStatus = lateStatus ?? 'buzz_failed';
  } else if (held) {
    depositStatus = HELD;
  } else if (handPaid) {
    depositStatus = HAND_PAID;
  } else if (isDepositComplete(webhookStatus)) {
    depositStatus = 'finished';
  } else {
    depositStatus = webhookStatus;
  }

  // Surface a rejected payment as its own Axiom alert — otherwise a `failed` event is
  // indistinguishable from routine status traffic in the logs, and this is the signal
  // support needs to see a stuck deposit resolve.
  if (webhookStatus === 'failed') {
    await log({
      type: 'warning',
      message: 'NowPayments reported deposit failed',
      paymentId,
      userId,
      status: depositStatus,
    });
  }

  // A redelivery that changes nothing must not tell the user again.
  let statusAdvanced = true;

  // Upsert the CryptoDeposit record on every webhook status
  if (event.payment_id) {
    try {
      // Fetch existing record for status ordering and data preservation
      const existing = await dbWrite.cryptoDeposit.findUnique({
        where: { paymentId: BigInt(event.payment_id) },
        select: { status: true, payAmount: true, outcomeAmount: true, buzzCredited: true,
                  bonusBuzz: true, multiplier: true, depositFee: true, serviceFee: true,
                  feeCurrency: true, paidFiat: true },
      });

      const depositData = {
        payCurrency: event.pay_currency ?? 'unknown',
        // A `failed` IPN typically carries null amounts; preserve the recorded values
        // instead of nulling them out (matches the sibling fields below).
        payAmount: event.actually_paid ?? (existing?.payAmount ?? null),
        outcomeAmount: event.outcome_amount ?? (existing?.outcomeAmount ?? null),
        buzzCredited: buzzAmount > 0 && !buzzGrantFailed ? buzzAmount : (existing?.buzzCredited ?? null),
        bonusBuzz: !buzzGrantFailed ? bonusBuzz : (existing?.bonusBuzz ?? null),
        multiplier: !buzzGrantFailed ? multiplierInt : (existing?.multiplier ?? null),
        depositFee: event.fee ? parseFloat(event.fee.depositFee) : (existing?.depositFee ?? null),
        serviceFee: event.fee ? parseFloat(event.fee.serviceFee) : (existing?.serviceFee ?? null),
        feeCurrency: event.fee?.currency ?? (existing?.feeCurrency ?? null),
        paidFiat: event.actually_paid_at_fiat ?? (existing?.paidFiat ?? null),
        chain,
      };

      // `failed`, `expired` and `refunded` outrank the in-flight statuses so NP's final word
      // closes a stuck row, but sit below buzz_failed and finished: a late one must not pull an
      // owed (buzz_failed, still swept by retryFailedDeposits) or credited (finished) deposit
      // into a terminal state, and a `finished` arriving after any of them must still win.
      const statusRank: Record<string, number> = {
        // unverified sits above the in-flight statuses: a confirming IPN NOWPayments has verified
        // re-owns the row but leaves it to the sweep, which a paid IPN already asked for.
        waiting: 0, unverified_exhausted: 0, confirming: 1, confirmed: 1, sending: 1, partially_paid: 1,
        unverified: 1.5,
        // Nothing automatic moves a held deposit; only a credit that finishes it can.
        failed: 2, expired: 2, refunded: 2, buzz_failed: 3, held: 3.5, finished: 4, hand_paid: 4,
      };
      const nextRank = statusRank[depositStatus] ?? 0;

      await dbWrite.cryptoDeposit.upsert({
        where: { paymentId: BigInt(event.payment_id) },
        create: {
          paymentId: BigInt(event.payment_id),
          userId,
          status: depositStatus,
          ...depositData,
        },
        update: { userId, ...depositData },
      });
      // Status only moves forward, and only from what the row holds at write time: another
      // delivery may have moved it since `existing` was read. finished is immutable.
      const { count } = await dbWrite.cryptoDeposit.updateMany({
        where: {
          paymentId: BigInt(event.payment_id),
          status: { notIn: Object.keys(statusRank).filter((s) => statusRank[s] >= nextRank) },
        },
        data: { status: depositStatus },
      });
      statusAdvanced = !existing || count > 0;
    } catch (e) {
      await log({
        message: 'Failed to upsert CryptoDeposit record',
        paymentId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  const normalizedStatus = held
    ? HELD
    : isDepositComplete(webhookStatus)
    ? 'finished'
    : webhookStatus;
  const granted = !buzzGrantFailed && !!transactionId && transactionId !== 'already_granted';
  // Support already settled this with the user.
  const tellUser = !buzzGrantFailed && !handPaid && (statusAdvanced || granted);
  if (tellUser) {
    // Best effort: a failed signal must not cost the user the notification below, which a
    // redelivery would no longer send.
    await signalClient
      .send({
        userId,
        target: SignalMessages.CryptoDepositUpdate,
        data: {
          paymentId: event.payment_id,
          status: normalizedStatus,
          amount: event.actually_paid,
          currency: event.pay_currency,
          outcomeAmount: event.outcome_amount,
        },
      })
      .catch((e) =>
        log({
          message: 'Failed to signal deposit update',
          paymentId,
          userId,
          error: e instanceof Error ? e.message : String(e),
        })
      );
  }

  // Send persistent notification for completed deposits
  if (tellUser && isDepositComplete(webhookStatus) && buzzAmount > 0) {
    const notificationType =
      webhookStatus === 'partially_paid' ? 'partially-paid' : 'deposit-confirmed';

    await createNotification({
      key: `${notificationType}:np-${paymentId}`,
      type: notificationType,
      category: NotificationCategory.Buzz,
      details: { buzzAmount, bonusBuzz: bonusBuzz ?? 0 },
      userId,
    }).catch((e) =>
      log({
        message: 'Failed to create deposit notification',
        paymentId,
        userId,
        error: e instanceof Error ? e.message : String(e),
      })
    );
  }

  // Log successful processing for observability
  await log({
    type: 'info',
    message: buzzGrantFailed
      ? 'Deposit processed with buzz_failed'
      : buzzAmount > 0
      ? 'Deposit processed successfully'
      : `Deposit status update: ${depositStatus}`,
    paymentId,
    userId,
    buzzAmount: buzzAmount || undefined,
    status: depositStatus,
    transactionId: transactionId || undefined,
  });

  return { userId, buzzAmount, transactionId, held: held || undefined, heldReason, failure };
};

/** A webhook-like event built from NowPayments' own record of the payment (GET /payment/:id). */
export const eventFromPayment = (
  payment: NOWPayments.CreatePaymentResponse
): NOWPayments.WebhookEvent => ({
  payment_id:
    typeof payment.payment_id === 'string' ? parseInt(payment.payment_id, 10) : payment.payment_id,
  payment_status: payment.payment_status,
  order_id: payment.order_id,
  outcome_amount: payment.outcome_amount,
  actually_paid: payment.actually_paid ? Number(payment.actually_paid) : undefined,
  pay_currency: payment.pay_currency,
  pay_address: payment.pay_address,
  parent_payment_id: payment.parent_payment_id,
  payin_hash: payment.payin_hash,
  created_at: payment.created_at,
});

/** Max concurrent requests to NP API when fetching individual payments */
const RECONCILE_FETCH_CONCURRENCY = 5;
/** Max concurrent deposit processing (buzz grants, DB writes, notifications) */
const RECONCILE_PROCESS_CONCURRENCY = 3;
/**
 * Max concurrent NP lookups per self-service reconcile click. Below the job's bound because many
 * users can click at once (the rate limit is per user), so outbound load is clicks × this.
 */
const USER_RECONCILE_FETCH_CONCURRENCY = 3;

type ReconcileDetail = {
  paymentId: string | number;
  status: string;
  action: 'already_processed' | 'processed' | 'failed' | 'skipped';
  error?: string;
  userId?: number;
  buzzAmount?: number;
  /** Paid, but this sweep will not credit it: the order names no member, or not the address owner. */
  refused?: true;
};

/**
 * Reconcile NOWPayments deposits by date range or specific payment IDs.
 * Fetches payments from the NP API, checks if buzz was granted,
 * and processes any missed deposits. Safe to re-run (idempotent).
 */
export const reconcileDeposits = async ({
  dateFrom,
  dateTo,
  paymentIds,
}: {
  dateFrom?: string;
  dateTo?: string;
  paymentIds?: number[];
}) => {
  // 1. Fetch payments from NP API
  const allPayments = paymentIds?.length
    ? await fetchPaymentsByIds(paymentIds)
    : dateFrom && dateTo
    ? await fetchPaymentsByDateRange(dateFrom, dateTo)
    : [];

  // 2. Filter for completed payments only
  const completedPayments = allPayments.filter((p) => isDepositComplete(p.payment_status));
  const openPayments = allPayments.filter(
    (p) => OPEN_DEPOSIT_STATUSES.includes(p.payment_status) && Number(p.actually_paid) > 0
  );
  // A moderator naming payment ids has chosen them. A date range follows the late-deposit rules, and
  // leaves another member's address alone once they are in force, because only then does the digest
  // list what it refused.
  const policy = paymentIds?.length ? null : await readLateCreditPolicy();
  const owners = policy?.inForce
    ? await getDepositAddressOwners([...completedPayments, ...openPayments])
    : new Map<string, number>();
  const isOtherMembersAddress = (p: NOWPayments.CreatePaymentResponse) => {
    const owner = owners.get(p.pay_address);
    const userId = userIdFromOrderId(p.order_id);
    return owner !== undefined && userId !== null && owner !== userId;
  };

  // 3. Process each completed payment with bounded concurrency
  const details = await mapWithConcurrency(
    completedPayments,
    RECONCILE_PROCESS_CONCURRENCY,
    (payment) =>
      reconcileSinglePayment(payment, isOtherMembersAddress(payment), policy?.forPayment(payment))
  );

  const recordedOpen = (
    await mapWithConcurrency(
      openPayments.filter((p) => !isOtherMembersAddress(p)),
      RECONCILE_PROCESS_CONCURRENCY,
      recordOpenPayment
    )
  ).filter(Boolean).length;

  const results = {
    totalPayments: allPayments.length,
    completedPayments: completedPayments.length,
    alreadyProcessed: 0,
    newlyProcessed: 0,
    failed: 0,
    skipped: 0,
    recordedOpen,
    details,
  };

  for (const d of details) {
    if (d.action === 'already_processed') results.alreadyProcessed++;
    else if (d.action === 'processed') results.newlyProcessed++;
    else if (d.action === 'failed') results.failed++;
    else if (d.action === 'skipped') results.skipped++;
  }

  return results;
};

/**
 * Records a paid, in-flight payment as an open deposit row (or advances its status), so the
 * open-deposit watch keeps polling it after it leaves the reconcile window. Credits nothing.
 */
async function recordOpenPayment(payment: NOWPayments.CreatePaymentResponse) {
  const paymentId = Number(payment.payment_id);
  if (!userIdFromOrderId(payment.order_id)) return false;
  try {
    const local = await dbRead.cryptoDeposit.findUnique({
      where: { paymentId: BigInt(paymentId) },
      select: { status: true },
    });
    if (local?.status === payment.payment_status) return false;
    await processDeposit(paymentId, payment.payment_status, eventFromPayment(payment));
    return true;
  } catch (e) {
    await log({
      message: 'Failed to record open deposit',
      paymentId,
      error: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
}

/** Fetch individual payments by ID with bounded concurrency. */
async function fetchPaymentsByIds(ids: number[]): Promise<NOWPayments.CreatePaymentResponse[]> {
  const results = await mapWithConcurrency(ids, RECONCILE_FETCH_CONCURRENCY, (id) =>
    nowpaymentsCaller.getPaymentStatus(id)
  );
  return results.filter((p): p is NOWPayments.CreatePaymentResponse => p != null);
}

/** Paginate through NP list API for a date range. Pages are fetched sequentially. */
async function fetchPaymentsByDateRange(
  dateFrom: string,
  dateTo: string
): Promise<NOWPayments.CreatePaymentResponse[]> {
  const PAGE_SIZE = 500;
  let page = 0;
  const allPayments: NOWPayments.CreatePaymentResponse[] = [];

  while (true) {
    const result = await nowpaymentsCaller.getListPayments({
      limit: PAGE_SIZE,
      page,
      dateFrom,
      dateTo,
      sortBy: 'created_at',
      orderBy: 'asc',
    });

    if (result === null) {
      throw new Error(`NP API returned error on page ${page} (dateFrom=${dateFrom}, dateTo=${dateTo})`);
    }

    if (result.data.length === 0) break;
    allPayments.push(...result.data);

    if (result.data.length < PAGE_SIZE) break;
    page++;
  }

  return allPayments;
}

/** Process a single payment: check idempotency, validate, grant buzz. */
async function reconcileSinglePayment(
  payment: NOWPayments.CreatePaymentResponse,
  otherMembersAddress: boolean,
  { skip, holdWhenUnsure }: { skip: string | null; holdWhenUnsure: boolean } = {
    skip: null,
    holdWhenUnsure: false,
  }
): Promise<ReconcileDetail> {
  const paymentId = payment.payment_id;
  const externalId = `np-deposit-${paymentId}`;

  // Check if buzz already granted via buzz service
  try {
    const existing = await getTransactionByExternalId(externalId);
    if (existing) {
      return { paymentId, status: payment.payment_status, action: 'already_processed' };
    }
  } catch {
    // If lookup fails, proceed to process (processDeposit is idempotent)
  }

  // Also check if we have a local CryptoDeposit that's already finished
  try {
    const localDeposit = await dbRead.cryptoDeposit.findUnique({
      where: { paymentId: BigInt(typeof paymentId === 'string' ? parseInt(paymentId, 10) : paymentId) },
      select: { status: true, buzzCredited: true },
    });
    if (
      (localDeposit?.status === 'finished' && localDeposit.buzzCredited != null) ||
      localDeposit?.status === HAND_PAID
    ) {
      return { paymentId, status: payment.payment_status, action: 'already_processed' };
    }
    if (localDeposit?.status === HELD) {
      return { paymentId, status: payment.payment_status, action: 'skipped', error: 'held' };
    }
  } catch {
    // Non-fatal, proceed to process
  }

  // Validate order_id format
  if (!userIdFromOrderId(payment.order_id)) {
    return {
      paymentId,
      status: payment.payment_status,
      action: 'skipped',
      error: `Invalid order_id: ${payment.order_id}`,
      refused: true,
    };
  }

  if (otherMembersAddress) {
    await log({
      type: 'warning',
      message: 'Deposit not credited: order names a different member than the address owner',
      paymentId,
      status: payment.payment_status,
    });
    return {
      paymentId,
      status: payment.payment_status,
      action: 'skipped',
      error: 'Order names a different member than the address owner',
      refused: true,
    };
  }

  if (skip)
    return {
      paymentId,
      status: payment.payment_status,
      action: 'skipped',
      error: `Late deposit left alone: ${skip}`,
    };

  // Process the deposit
  try {
    const event = eventFromPayment(payment);

    const depositResult = await processDeposit(
      typeof paymentId === 'string' ? parseInt(paymentId, 10) : paymentId,
      payment.payment_status,
      event,
      undefined,
      { holdWhenUnsure }
    );

    return {
      paymentId,
      status: payment.payment_status,
      action: 'processed',
      userId: depositResult.userId,
      buzzAmount: depositResult.buzzAmount,
    };
  } catch (e) {
    return {
      paymentId,
      status: payment.payment_status,
      action: 'failed',
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Re-read each run, so a payment that changed while the last one was listing is not missed. */
const LATE_OVERLAP_MS = 60 * 60 * 1000;

/**
 * Credits paid deposits the creation-date sweep no longer lists and keeps the rest on the open list,
 * which every run checks again. Holds when the hand-grant scan is unsure: months of grants may
 * precede the money. The stored point moves once everything found is settled or on that list, so a
 * payment that keeps failing does not stop it. Returns null while no record switches this on.
 */
export const creditLateDeposits = async ({
  listUntil,
  creditUntil,
}: {
  /** Epoch ms after which no new NowPayments page is read. */
  listUntil: number;
  /** Later than `listUntil`, so a slow listing still leaves time to credit what it found. */
  creditUntil: number;
}) => {
  const { since: startTime } = await readLateDepositRecord();
  if (!startTime) return null;
  // Fails now, not after the listing, when a list cannot be read.
  await readLateDepositRules();
  const progress = await readLateProgress();

  const overlapped = new Date((progress.readTo?.getTime() ?? 0) - LATE_OVERLAP_MS);
  const since = overlapped > startTime ? overlapped : startTime;
  const listing = await listLateDeposits(since, listUntil);

  // Read again: a listing takes many minutes, and the record may have changed or been removed to
  // stop this.
  const rules = await readLateDepositRules();
  const { since: startNow } = rules;
  if (!startNow) return null;
  const open = new Map(progress.open.map((entry) => [entry.paymentId, entry]));
  for (const { paymentId, status } of await readRefusedDeposits())
    if (!open.has(paymentId))
      open.set(paymentId, {
        paymentId,
        status,
        reason: 'deferred',
        checkedAt: new Date(0),
      });
  for (const { paymentId, status } of listing.unreadable)
    open.set(paymentId, { paymentId, status, reason: 'unreadable', checkedAt: new Date(0) });
  for (const id of rules.dismissed) open.delete(id);

  const settle = async (
    payment: NOWPayments.CreatePaymentResponse
  ): Promise<'credited' | 'settled' | LateDepositReason> => {
    if (Date.now() >= creditUntil) return 'deferred';
    const paymentId = Number(payment.payment_id);
    try {
      const verdict = await assessLateDeposit(payment, rules);
      if (verdict !== 'credit') return verdict;
      // Only an entry from the open list can fail this: what was just listed is filtered below.
      if (payment.updated_at < startNow) return 'before_start';
      const { transactionId, held } = await processDeposit(
        paymentId,
        payment.payment_status,
        eventFromPayment(payment),
        undefined,
        { holdWhenUnsure: true }
      );
      if (held) return 'held';
      // Settled only on proof: anything else stays on the list.
      if (!transactionId) return 'failed';
      return transactionId === 'already_granted' ? 'settled' : 'credited';
    } catch (e) {
      await log({
        message: 'Late deposit failed',
        paymentId,
        error: e instanceof Error ? e.message : String(e),
      });
      return 'failed';
    }
  };

  let credited = 0;
  const settleAndRecord = async (payment: NOWPayments.CreatePaymentResponse) => {
    const paymentId = Number(payment.payment_id);
    const outcome = await settle(payment);
    if (outcome === 'credited') credited++;
    if (outcome === 'credited' || outcome === 'settled') open.delete(paymentId);
    else
      open.set(paymentId, {
        paymentId,
        status: payment.payment_status,
        reason: outcome,
        checkedAt: outcome === 'deferred' ? new Date(0) : new Date(),
      });
  };

  const found = listing.payments.filter(
    (p) => p.updated_at >= startNow && !rules.dismissed.has(Number(p.payment_id))
  );
  await mapWithConcurrency(found, RECONCILE_PROCESS_CONCURRENCY, settleAndRecord);

  // Longest unchecked first, so a list too long for one run is still covered over several.
  const foundIds = new Set(found.map((p) => Number(p.payment_id)));
  const recheck = [...open.values()]
    .filter((entry) => !foundIds.has(entry.paymentId))
    .sort((a, b) => a.checkedAt.getTime() - b.checkedAt.getTime());
  let notRechecked = 0;
  await mapWithConcurrency(recheck, RECONCILE_PROCESS_CONCURRENCY, async (entry) => {
    if (Date.now() >= creditUntil) {
      notRechecked++;
      return;
    }
    const { paymentId } = entry;
    try {
      const payment = await nowpaymentsCaller.getPaymentStatus(paymentId);
      if (!payment || Number(payment.payment_id) !== paymentId)
        throw new Error('not found on NowPayments');
      if (isDepositComplete(payment.payment_status)) await settleAndRecord(payment);
      else
        open.set(paymentId, { ...entry, status: payment.payment_status, checkedAt: new Date() });
    } catch (e) {
      open.set(paymentId, { ...entry, checkedAt: new Date() });
      await log({
        message: 'Late deposit re-check failed',
        paymentId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  });

  const unread = listing.complete ? null : { from: since, to: listing.readBackTo };
  await saveLateProgress({
    readTo: listing.complete ? listing.startedAt : progress.readTo,
    unread,
    unidentifiedAt: listing.unidentified.length ? listing.startedAt : progress.unidentifiedAt,
    open: [...open.values()],
  });

  const countOpen = (reason: LateDepositReason) =>
    [...open.values()].filter((entry) => entry.reason === reason).length;
  return {
    credited,
    held: countOpen('held'),
    failed: countOpen('failed'),
    open: open.size,
    notRechecked,
    unread,
    pages: listing.pages,
    unreadable: countOpen('unreadable'),
    unidentified: listing.unidentified.length,
    unidentifiedRows: listing.unidentified.slice(0, 20),
    listError: listing.error,
  };
};

/**
 * How an automatic path treats one payment. `skip`, the reason or null: a late one left to a person
 * or dismissed by one, or any late one while the record cannot be read. `holdWhenUnsure`: late, so
 * hand grants may already cover it. While no record exists neither applies: the paths then work as
 * they did before late deposits.
 */
export const readLateCreditPolicy = async () => {
  const record = await readLateDepositRecord().catch(async (e) => {
    await log({
      message: 'Late-deposit record unreadable; late deposits skipped',
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  });
  const leaveAlone = record && new Set([...record.excluded, ...record.dismissed]);
  return {
    leaveAlone,
    /** The record has a start time, or cannot be read and so counts as having one. */
    inForce: !record || !!record.since,
    forPayment: (payment: NOWPayments.CreatePaymentResponse) => {
      const late = isLateDeposit(payment.created_at);
      return {
        skip: !late
          ? null
          : !leaveAlone
          ? 'the late-deposit record cannot be read'
          : leaveAlone.has(Number(payment.payment_id))
          ? 'excluded or dismissed'
          : null,
        holdWhenUnsure: late && !!record?.since,
      };
    },
  };
};

type LateCreditPolicy = Awaited<ReturnType<typeof readLateCreditPolicy>>;

/** Max retries before marking a deposit as permanently failed (72 retries × 10 min = 12 hours). */
const MAX_BUZZ_RETRIES = 72;
const MAX_SWEEP_OWED = 50;
const MAX_SWEEP_UNVERIFIED = 25;

/**
 * Sweep CryptoDeposit records stuck in buzz_failed or unverified and retry granting buzz.
 * Re-fetches from the NP API for fresh data before each retry.
 */
export const retryFailedDeposits = async () => {
  const policy = await readLateCreditPolicy();
  // Owed deposits first, each status with its own cap, so unconfirmed claims never crowd them out.
  const sweep = (status: string, take: number) =>
    dbRead.cryptoDeposit.findMany({
      where: {
        status,
        retryCount: { lt: MAX_BUZZ_RETRIES },
        paymentId: { notIn: [...(policy.leaveAlone ?? [])].map(BigInt) },
      },
      select: { paymentId: true, retryCount: true, status: true },
      orderBy: [{ retryCount: 'asc' }, { updatedAt: 'asc' }],
      take,
    });
  const failedDeposits = [
    ...(await sweep('buzz_failed', MAX_SWEEP_OWED)),
    ...(await sweep('unverified', MAX_SWEEP_UNVERIFIED)),
  ];

  if (!failedDeposits.length) return { retried: 0, succeeded: 0, failed: 0, exhausted: 0, held: 0 };

  let succeeded = 0;
  let failed = 0;
  let exhausted = 0;
  let held = 0;

  const countRetry = async (
    deposit: { paymentId: bigint; retryCount: number; status: string },
    error?: string
  ) => {
    // With the record unreadable a late deposit cannot be credited, so no attempt is used up.
    if (!policy.leaveAlone) {
      failed++;
      return;
    }
    const where = { paymentId: deposit.paymentId, status: deposit.status };
    const newCount = deposit.retryCount + 1;
    if (newCount < MAX_BUZZ_RETRIES) {
      await dbWrite.cryptoDeposit.updateMany({ where, data: { retryCount: { increment: 1 } } });
      failed++;
      return;
    }
    // Support tells a deposit NOWPayments never confirmed from one whose grant kept failing.
    const neverVerified = deposit.status === 'unverified';
    await dbWrite.cryptoDeposit.updateMany({
      where,
      data: { retryCount: newCount, status: neverVerified ? 'unverified_exhausted' : 'failed' },
    });
    await log(
      neverVerified
        ? {
            stage: 'payment-verify-exhausted',
            message: 'NOWPayments never confirmed this deposit, marked unverified_exhausted',
            paymentId: Number(deposit.paymentId),
            retryCount: newCount,
            error,
          }
        : {
            message: 'Deposit exhausted max retries, marked as failed',
            paymentId: Number(deposit.paymentId),
            retryCount: newCount,
            error,
          }
    );
    exhausted++;
  };

  for (const deposit of failedDeposits) {
    const numericId = Number(deposit.paymentId);

    try {
      // Re-fetch from NP API for fresh data (outcome_amount may have been updated)
      const payment = await nowpaymentsCaller.getPaymentStatus(numericId);
      if (
        !payment ||
        Number(payment.payment_id) !== numericId ||
        !isDepositComplete(payment.payment_status)
      ) {
        await countRetry(deposit);
        continue;
      }

      const { skip, holdWhenUnsure } = policy.forPayment(payment);
      if (skip) continue;
      const event = eventFromPayment(payment);

      await processDeposit(numericId, payment.payment_status, event, undefined, {
        holdWhenUnsure,
      });

      // Check if processDeposit succeeded (status should now be 'finished')
      const updated = await dbRead.cryptoDeposit.findUnique({
        where: { paymentId: deposit.paymentId },
        select: { status: true },
      });

      if (updated?.status === 'finished') {
        // Reset retryCount on success
        await dbWrite.cryptoDeposit.update({
          where: { paymentId: deposit.paymentId },
          data: { retryCount: 0 },
        });
        await log({
          type: 'info',
          message: 'Retry sweep: deposit recovered successfully',
          paymentId: numericId,
          retriesUsed: deposit.retryCount,
        });
        succeeded++;
      } else if (updated?.status === 'buzz_failed') {
        await countRetry({ ...deposit, status: 'buzz_failed' });
      } else if (updated?.status === 'unverified') {
        await countRetry(deposit);
      } else if (updated?.status === HELD) {
        held++;
      } else {
        // Status changed by another path (e.g., webhook fixed it) — skip
        succeeded++;
      }
    } catch (e) {
      await countRetry(deposit, e instanceof Error ? e.message : String(e));
    }
  }

  return { retried: failedDeposits.length, succeeded, failed, exhausted, held };
};

const openDepositWhere = () => ({
  status: { in: [...OPEN_DEPOSIT_STATUSES, 'partially_paid'] },
  payAmount: { gt: 0 },
});

/**
 * The open-deposit list and its health counts, read from CryptoDeposit only: no NOWPayments
 * call and no writes, so support can read it as often as it likes.
 */
export const getOpenDepositReport = async () => {
  const [rows, finishedUncredited] = await Promise.all([
    dbRead.cryptoDeposit.findMany({
      where: { OR: [openDepositWhere(), { status: HELD }] },
      select: {
        paymentId: true,
        userId: true,
        status: true,
        payCurrency: true,
        payAmount: true,
        createdAt: true,
        user: { select: { username: true } },
      },
      orderBy: { createdAt: 'asc' },
    }),
    dbRead.cryptoDeposit.count({
      where: { OR: [{ status: 'buzz_failed' }, { status: 'finished', buzzCredited: null }] },
    }),
  ]);

  const now = dayjs.utc();
  const items: OpenDepositDigestItem[] = rows.map((row) => ({
    paymentId: row.paymentId.toString(),
    userId: row.userId,
    username: row.user?.username ?? 'unknown',
    status: row.status,
    payCurrency: row.payCurrency,
    payAmount: row.payAmount,
    daysOpen: now.diff(row.createdAt, 'day'),
    held: row.status === HELD,
  }));
  const open = items.filter((i) => !i.held);

  return {
    items,
    counts: {
      open: open.length,
      oldestOpenDays: open[0]?.daysOpen ?? 0,
      held: items.length - open.length,
      finishedUncredited,
    },
  };
};

export { WATCH_CREDIT_OK_KEY, WATCH_PAYMENT_IDS_KEY };

const readPaymentIdList = async (key: string): Promise<number[]> => {
  let value: unknown;
  try {
    value = await dbKV.get<unknown>(key, []);
  } catch (e) {
    await log({
      message: 'Watch list unreadable',
      key,
      error: e instanceof Error ? e.message : String(e),
    });
    return [];
  }
  if (value == null) return [];
  if (!Array.isArray(value)) {
    await log({ message: 'Watch list is not an array; ignored', key });
    return [];
  }
  const ids = value.filter((v): v is number => Number.isSafeInteger(v) && (v as number) > 0);
  if (ids.length !== value.length)
    await log({ message: 'Watch list has entries that are not payment ids; skipped', key });
  return [...new Set(ids)];
};

/** NowPayments statuses that close a payment without paying it; recording one never credits. */
const CLOSED_UNPAID_STATUSES = ['failed', 'expired', 'refunded'];

/**
 * Listed ids the row-driven watch did not poll. Writes a row only for a closed-unpaid status, or for
 * an id on the credit-ok list: a row in flight would let the row-driven watch credit it unconfirmed.
 */
const watchListedPayments = async (
  listed: number[],
  creditOk: Set<number>,
  polled: Set<number>,
  heldBack: Map<number, string>,
  policy: LateCreditPolicy
) => {
  if (!listed.length) return [];
  const rows = await dbRead.cryptoDeposit.findMany({
    where: { paymentId: { in: listed.map((id) => BigInt(id)) } },
    select: { paymentId: true, status: true },
  });
  const rowStatus = new Map(rows.map((r) => [Number(r.paymentId), r.status]));

  return mapWithConcurrency(
    listed,
    RECONCILE_FETCH_CONCURRENCY,
    async (paymentId): Promise<ListedPaymentDigestItem> => {
      const existing = rowStatus.get(paymentId) ?? null;
      const report = (state: ListedPaymentState, status: string | null) => ({
        paymentId: String(paymentId),
        state,
        status,
      });
      const reportPaid = async (status: string) => {
        // An unreadable ledger must not hide a payment that may still need a confirmation.
        const credit = await getTransactionByExternalId(`np-deposit-${paymentId}`).catch(
          () => null
        );
        return report(credit ? 'credited' : 'awaiting_ok', status);
      };
      const npStatusHeldBack = heldBack.get(paymentId);
      if (npStatusHeldBack) return reportPaid(npStatusHeldBack);
      if (polled.has(paymentId)) return report('has_row', existing);
      if (existing === HELD) return report('held', existing);
      if (existing && !OPEN_DEPOSIT_STATUSES.includes(existing)) return report('has_row', existing);

      try {
        const payment = await nowpaymentsCaller.getPaymentStatus(paymentId);
        if (!payment || Number(payment.payment_id) !== paymentId)
          throw new Error('not found on NowPayments');
        const status = payment.payment_status;
        if (status === 'waiting') return report(existing ? 'has_row' : 'no_row', status);
        if (!creditOk.has(paymentId) && !CLOSED_UNPAID_STATUSES.includes(status)) {
          await log({
            type: 'warning',
            message: 'Listed payment not confirmed for credit; left alone',
            paymentId,
            status,
          });
          return isDepositComplete(status) ? reportPaid(status) : report('in_flight', status);
        }
        const { skip, holdWhenUnsure } = policy.forPayment(payment);
        if (skip && isDepositComplete(status)) return report('left_alone', status);
        await processDeposit(paymentId, status, eventFromPayment(payment), undefined, {
          holdWhenUnsure,
        });
        return report('recorded', status);
      } catch (e) {
        await log({
          message: 'Listed payment check failed',
          paymentId,
          error: e instanceof Error ? e.message : String(e),
        });
        return report('lookup_failed', existing);
      }
    }
  );
};

/**
 * How far back the daily sweep re-polls failed/expired rows: one NowPayments lookup per row per day.
 * It is also where retrying stops: a late attempt that keeps failing stays failed and is retried
 * daily until the row ages out of this window.
 */
const LATE_FINISH_LOOKBACK_DAYS = 30;

const lateFinishWhere = () => ({
  createdAt: { gte: dayjs.utc().subtract(LATE_FINISH_LOOKBACK_DAYS, 'day').toDate() },
  // No payAmount filter: a row closed before its amount was recorded can still finish.
  status: { in: LATE_FINISH_STATUSES },
});

/**
 * Credits a closed deposit NowPayments now reports paid (processDeposit fails closed on a late row).
 * Logs each attempt processDeposit returns from, credited or not; returns whether the row is now finished.
 */
const processLateFinish = async (
  paymentId: number,
  row: { status: string; createdAt: Date },
  payment: NOWPayments.CreatePaymentResponse,
  holdWhenUnsure: boolean
) => {
  const { userId, buzzAmount, transactionId, heldReason, failure } = await processDeposit(
    paymentId,
    payment.payment_status,
    eventFromPayment(payment),
    undefined,
    { holdWhenUnsure }
  );
  const after = await dbWrite.cryptoDeposit.findUnique({
    where: { paymentId: BigInt(paymentId) },
    select: { status: true, buzzCredited: true },
  });
  const credited = after?.status === 'finished';
  logToAxiom({
    name: 'nowpayments-late-finish',
    type: 'warning',
    paymentId,
    userId,
    credited,
    held: after?.status === HELD,
    handPaid: after?.status === HAND_PAID,
    payload: { heldReason },
    error: failure,
    buzz: buzzAmount,
    transactionId,
    npStatus: payment.payment_status,
    previousStatus: row.status,
    status: after?.status ?? null,
    buzzCredited: after?.buzzCredited ?? null,
    rowAgeDays: dayjs.utc().diff(row.createdAt, 'day'),
  });
  return credited;
};

/** The late job runs hourly; past this, its open list may be missing new payments. */
const LATE_STALE_HOURS = 3;

/** Just over a day: the digest is daily, and by then later runs may no longer list the row. */
const UNIDENTIFIED_REPORT_HOURS = 25;

const lateProblem = ({ readTo, unread, unidentifiedAt }: LateProgress) => {
  const notRead = unread
    ? ` Payments changed between ${unread.from.toISOString()} and ${unread.to.toISOString()} have not all been read.`
    : '';
  if (!readTo) return `The search for late deposits has not completed a run yet.${notRead}`;
  const problems: string[] = [];
  if (unread || dayjs.utc().diff(readTo, 'hour') >= LATE_STALE_HOURS)
    problems.push(
      `The search for late deposits last completed a run at ${readTo.toISOString()}.${notRead}`
    );
  if (unidentifiedAt && dayjs.utc().diff(unidentifiedAt, 'hour') < UNIDENTIFIED_REPORT_HOURS)
    problems.push(
      `NowPayments last listed a deposit with no usable payment id at ${unidentifiedAt.toISOString()}. It is not in this list; the job's log has what is known of it.`
    );
  return problems.length ? problems.join(' ') : null;
};

/**
 * What the late job could not settle, what members asked for, and every deposit held since the start
 * time, late or not; without what is settled by now.
 */
const reportLateDeposits = async (): Promise<LateDepositDigest> => {
  const { since } = await readLateDepositRecord();
  if (!since) return { items: [], problem: null };
  // Reads the watch lists too: a bad entry there stops the job, and this is where a person sees why.
  const rules = await readLateDepositRules();
  const progress = await readLateProgress();
  type Entry = { paymentId: number; status: string; reason: LateDepositReason; payinHash?: string };
  const entries = new Map<number, Entry>();
  for (const entry of progress.open) entries.set(entry.paymentId, entry);
  for (const entry of await readMemberAsked())
    entries.set(entry.paymentId, { ...entry, reason: 'member_asked' });
  // Read from our own rows: the late job lists no payment NowPayments last changed before the start.
  const held = await dbRead.cryptoDeposit.findMany({
    where: { status: HELD, updatedAt: { gte: since } },
    select: { paymentId: true, status: true },
  });
  for (const { paymentId, status } of held)
    if (!entries.has(Number(paymentId)))
      entries.set(Number(paymentId), { paymentId: Number(paymentId), status, reason: 'held' });
  const open = [...entries.values()].filter((entry) => !rules.dismissed.has(entry.paymentId));
  const items = await mapWithConcurrency(
    open,
    RECONCILE_FETCH_CONCURRENCY,
    async ({ paymentId, status, reason, payinHash }) => {
      const state = await settledState(paymentId, rules, payinHash).catch(() => null);
      if (state === 'settled') return [];
      return [{ paymentId: String(paymentId), status, reason: state ?? reason }];
    }
  );
  return { items: items.flat(), problem: lateProblem(progress) };
};

/**
 * Polls NOWPayments once for each paid deposit still in flight, so one that settles long after it was
 * created is credited even if its IPN never arrives. Settled payments go through processDeposit, closed ones record their status.
 * Then checks the listed ids (WATCH_PAYMENT_IDS_KEY) that have no row to poll. A listed id is
 * credited only once it is also on WATCH_CREDIT_OK_KEY, including one whose open row this loop polls.
 * Also re-polls failed/expired rows from the last LATE_FINISH_LOOKBACK_DAYS, crediting only those
 * NOWPayments now reports finished or partially_paid.
 */
export const watchOpenDeposits = async () => {
  const listed = await readPaymentIdList(WATCH_PAYMENT_IDS_KEY);
  const creditOk = new Set(listed.length ? await readPaymentIdList(WATCH_CREDIT_OK_KEY) : []);
  const awaitingOk = new Set(listed.filter((id) => !creditOk.has(id)));
  const policy = await readLateCreditPolicy();
  // Listed ids whose row this loop would have credited: the row may predate the listing (an IPN).
  const heldBack = new Map<number, string>();

  const [open, closedUnpaid] = await Promise.all([
    dbRead.cryptoDeposit.findMany({
      where: openDepositWhere(),
      select: { paymentId: true, status: true, createdAt: true },
    }),
    dbRead.cryptoDeposit.findMany({
      where: lateFinishWhere(),
      select: { paymentId: true, status: true, createdAt: true },
    }),
  ]);
  const rows = [
    ...open.map((row) => ({ ...row, late: false })),
    ...closedUnpaid.map((row) => ({ ...row, late: true })),
  ];

  const outcomes = await mapWithConcurrency(rows, RECONCILE_FETCH_CONCURRENCY, async (row) => {
    const paymentId = Number(row.paymentId);
    try {
      const payment = await nowpaymentsCaller.getPaymentStatus(paymentId);
      if (!payment) throw new Error('not found on NowPayments');
      if (Number(payment.payment_id) !== paymentId) throw new Error('different payment returned');
      const complete = isDepositComplete(payment.payment_status);
      if (awaitingOk.has(paymentId) && complete) {
        heldBack.set(paymentId, payment.payment_status);
        return { lookupFailed: false, closed: false, lateFinished: false };
      }
      const { skip, holdWhenUnsure } = policy.forPayment(payment);
      if (skip && complete) return { lookupFailed: false, closed: false, lateFinished: false };
      // A closed row only ever moves to a credit; any other NP status leaves it as it is.
      if (row.late) {
        if (!complete) return { lookupFailed: false, closed: false, lateFinished: false };
        const lateFinished = await processLateFinish(paymentId, row, payment, holdWhenUnsure);
        return { lookupFailed: false, closed: false, lateFinished };
      }
      if (payment.payment_status !== row.status || complete) {
        await processDeposit(
          paymentId,
          payment.payment_status,
          eventFromPayment(payment),
          undefined,
          { holdWhenUnsure }
        );
      }
      return {
        lookupFailed: false,
        closed: !OPEN_DEPOSIT_STATUSES.includes(payment.payment_status),
        lateFinished: false,
      };
    } catch (e) {
      await log({
        message: 'Open deposit check failed',
        paymentId,
        error: e instanceof Error ? e.message : String(e),
      });
      return { lookupFailed: true, closed: false, lateFinished: false };
    }
  });

  const listedReport = await watchListedPayments(
    listed,
    creditOk,
    new Set(rows.map((r) => Number(r.paymentId))),
    heldBack,
    policy
  );

  // A failure here must not cost the open-deposit digest.
  const ledger = await checkCreditedDepositsInLedger().catch(
    async (e): Promise<LedgerCheckReport> => {
      const error = e instanceof Error ? e.message : String(e);
      await log({ message: 'Ledger check for credited deposits failed', error });
      return { missing: [], lookupFailed: 0, failedIds: [], notChecked: 0, error };
    }
  );

  const late = await reportLateDeposits().catch(async (e): Promise<LateDepositDigest> => {
    const error = e instanceof Error ? e.message : String(e);
    await log({ message: 'Late deposit report failed', error });
    return { items: [], problem: `The list of late deposits could not be read: ${error}` };
  });

  const report = await getOpenDepositReport();
  return {
    checked: rows.length,
    closed: outcomes.filter((o) => o.closed).length,
    lateFinished: outcomes.filter((o) => o.lateFinished).length,
    lookupFailed: outcomes.filter((o) => o.lookupFailed).length,
    counts: report.counts,
    digest: report.items.filter((i) => !i.held && i.daysOpen >= OPEN_DEPOSIT_DIGEST_AFTER_DAYS),
    listed: listedReport,
    ledger,
    late,
  };
};

/** Hard cap on perPage to prevent abuse */
const MAX_PER_PAGE = 25;

export const getDepositHistory = async (userId: number, page = 1, perPage = 3) => {
  page = Math.max(1, page);
  perPage = Math.min(Math.max(1, perPage), MAX_PER_PAGE);

  const [deposits, total] = await Promise.all([
    dbRead.cryptoDeposit.findMany({
      where: { userId, status: { notIn: UNVERIFIED_DEPOSIT_STATUSES } },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * perPage,
      take: perPage,
    }),
    dbRead.cryptoDeposit.count({
      where: { userId, status: { notIn: UNVERIFIED_DEPOSIT_STATUSES } },
    }),
  ]);

  return {
    deposits: deposits.map((d) => ({
      paymentId: Number(d.paymentId),
      date: d.createdAt.toISOString(),
      amountSent: d.payAmount,
      currencySent: d.payCurrency,
      outcomeAmount: d.outcomeAmount ?? 0,
      buzzCredited: d.buzzCredited,
      bonusBuzz: d.bonusBuzz,
      multiplier: d.multiplier,
      status: d.status,
      depositFee: d.depositFee,
      serviceFee: d.serviceFee,
      feeCurrency: d.feeCurrency,
      paidFiat: d.paidFiat,
      chain: d.chain,
    })),
    total,
  };
};

export type SupportedCurrencyNetwork = {
  code: string;
  name: string;
  network: string | null | undefined;
  ticker: string | null | undefined;
  logoUrl: string | null | undefined;
  isStable: boolean;
  minAmount: number | null;
  minAmountUsd: number | null;
  chain: string | null;
  /**
   * False while NowPayments has the coin off. The selector hides it; DepositHistory and the
   * deposit signal still read it to name past deposits. Missing in a list cached before it existed.
   */
  availableForPayment?: boolean;
};

export type SupportedCurrencyGroup = {
  ticker: string;
  name: string;
  networks: SupportedCurrencyNetwork[];
};

const CACHE_KEY = REDIS_KEYS.CACHES.SUPPORTED_CRYPTO_CURRENCIES;

/**
 * Run async tasks with bounded concurrency.
 * Returns results in the same order as the input items.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

// The supported-currency list is GLOBAL (identical for every user) and changes
// rarely — it is already redis-cached for 3h and refreshed via an admin `del` of
// CACHE_KEY. An in-proc memo in front of it collapses the frequent
// redis.packed.get + msgpackr decode into ~1 read / TTL / pod. TTL is longer than
// the system-cache blobs (this list barely moves) but still bounded so an admin
// CACHE_KEY refresh propagates within a minute per pod. The result is served
// straight to serialization (no mutation — verified), so it opts into
// { freeze: true } to structurally reject a future in-place mutation of the
// shared array.
const SUPPORTED_CURRENCIES_INPROC_TTL_MS = 60_000;

// Sentinel so the public getter can distinguish "upstream NowPayments returned no
// data" (→ fail open to []) from a real infra error (→ propagate). Thrown instead
// of returning [] so createTtlMemo does NOT memoize the empty fallback — the next
// call retries the upstream fetch immediately, preserving the original semantics.
class NowPaymentsCurrencyUnavailableError extends Error {}

const getSupportedCurrenciesMemo = createTtlMemo<SupportedCurrencyGroup[]>(async () => {
  // Check cache first
  const cached = await redis.packed.get<SupportedCurrencyGroup[]>(CACHE_KEY);
  if (cached) return cached;

  const [merchantCoins, fullCurrencies] = await Promise.all([
    nowpaymentsCaller.getMerchantCoins(),
    nowpaymentsCaller.getFullCurrencies(),
  ]);

  if (!merchantCoins || !fullCurrencies) {
    await log({
      message: 'Failed to fetch currency data from NowPayments',
      hasMerchantCoins: !!merchantCoins,
      hasFullCurrencies: !!fullCurrencies,
    });
    throw new NowPaymentsCurrencyUnavailableError('Failed to fetch currency data from NowPayments');
  }

  const selectedCodes = new Set(merchantCoins.selectedCurrencies.map((c) => c.toLowerCase()));

  // Filter full currencies to only our selected ones with a known network
  const selectedCurrencies = fullCurrencies.currencies
    .filter((c) => selectedCodes.has(c.code.toLowerCase()))
    .filter((c) => !!c.network);

  // Fetch min amounts with bounded concurrency to avoid overwhelming NowPayments API
  const currenciesWithMin: SupportedCurrencyNetwork[] = await mapWithConcurrency(
    selectedCurrencies,
    MAX_CONCURRENT_MIN_AMOUNT_REQUESTS,
    async (currency) => {
      const minAmount = await nowpaymentsCaller.getMinimumPaymentAmount({
        currency_from: currency.code,
        currency_to: 'usdcbase',
        fiat_equivalent: 'usd',
      });

      return {
        code: currency.code,
        name: currency.name,
        network: currency.network,
        ticker: currency.ticker,
        logoUrl: currency.logo_url,
        isStable: currency.is_stable ?? false,
        minAmount: minAmount?.min_amount ?? null,
        minAmountUsd: minAmount?.fiat_equivalent ?? null,
        chain: currency.network
          ? getChainForNetworkWithFallback(currency.network).chain
          : null,
        // Only an explicit false hides a coin, so a change to NowPayments' response can't empty the page.
        availableForPayment: currency.available_for_payment !== false,
      };
    }
  );

  // Group by ticker
  const grouped: Record<string, SupportedCurrencyGroup> = {};

  for (const currency of currenciesWithMin) {
    const ticker = (currency.ticker ?? currency.code).toLowerCase();
    if (!grouped[ticker]) {
      grouped[ticker] = {
        ticker,
        name: currency.name,
        networks: [],
      };
    }
    grouped[ticker].networks.push(currency);
  }

  const result = Object.values(grouped);

  // Cache for 3 hours — currency list rarely changes
  await redis.packed.set(CACHE_KEY, result, { EX: CacheTTL.hour * 3 });

  return result;
}, SUPPORTED_CURRENCIES_INPROC_TTL_MS, undefined, { freeze: true });

export const clearSupportedCurrenciesMemo = () => getSupportedCurrenciesMemo.clear();

export const getSupportedCurrencies = async (): Promise<SupportedCurrencyGroup[]> => {
  try {
    return await getSupportedCurrenciesMemo();
  } catch (e) {
    // Preserve the original fail-open: an upstream NowPayments miss yields [];
    // any other (infra) error propagates unchanged — and neither is memoized.
    if (e instanceof NowPaymentsCurrencyUnavailableError) return [];
    throw e;
  }
};

/**
 * Reconcile deposits for a specific user by fetching all their payments from NP.
 * Used for self-service "check my deposits" button on the deposit card.
 * Fetches by each wallet's smartAccount (parent payment ID) to find child payments.
 */
export const reconcileUserDeposits = async (userId: number) => {
  const start = Date.now();

  const wallets = await dbRead.cryptoWallet.findMany({
    where: { userId },
    select: { smartAccount: true },
  });

  if (!wallets.length) {
    await log({ type: 'info', message: 'User reconciliation: no wallets', userId });
    return { checked: 0, found: 0, processed: 0 };
  }

  let found = 0;
  let processed = 0;
  const policy = await readLateCreditPolicy();

  for (const wallet of wallets) {
    if (!wallet.smartAccount) continue;
    const parentId = Number(wallet.smartAccount);

    const parentPayment = await nowpaymentsCaller.getPaymentStatus(parentId);
    if (!parentPayment) continue;

    // Parents are wallet-style (no invoice) — each user payment is a child listed in
    // `payment_extra_ids`. Walk those to find every deposit made against this wallet.
    const childIds = parentPayment.payment_extra_ids ?? [];
    const childPayments = (
      await mapWithConcurrency(childIds, USER_RECONCILE_FETCH_CONCURRENCY, (id) =>
        nowpaymentsCaller.getPaymentStatus(id)
      )
    ).filter((p): p is NOWPayments.CreatePaymentResponse => p != null);
    const payments = [parentPayment, ...childPayments];

    for (const payment of payments) {
      if (!isDepositComplete(payment.payment_status)) continue;
      if (payment.order_id !== `user:${userId}`) continue;
      found++;

      const numericId =
        typeof payment.payment_id === 'string'
          ? parseInt(payment.payment_id, 10)
          : payment.payment_id;

      // Check if already processed
      const existingTx = await getTransactionByExternalId(`np-deposit-${numericId}`).catch(
        () => null
      );
      const existingDeposit = await dbRead.cryptoDeposit.findUnique({
        where: { paymentId: BigInt(numericId) },
        select: { status: true, buzzCredited: true },
      });

      if (
        existingTx ||
        existingDeposit?.status === HELD ||
        existingDeposit?.status === HAND_PAID ||
        (existingDeposit?.status === 'finished' && existingDeposit.buzzCredited)
      ) {
        continue;
      }

      const { skip, holdWhenUnsure } = policy.forPayment(payment);
      if (skip) {
        // The member is told nothing, so the digest has someone follow up.
        if (policy.leaveAlone)
          await saveMemberAsked(payment).catch((e) =>
            log({
              message: 'User reconciliation: skipped payment not saved for the digest',
              paymentId: numericId,
              userId,
              error: e instanceof Error ? e.message : String(e),
            })
          );
        continue;
      }

      try {
        const event = eventFromPayment(payment);

        await processDeposit(numericId, payment.payment_status, event, undefined, {
          holdWhenUnsure,
        });
        processed++;
      } catch (e) {
        await log({
          message: 'User reconciliation: failed to process deposit',
          paymentId: numericId,
          userId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  const duration = Date.now() - start;
  await log({
    type: 'info',
    message: `User reconciliation complete`,
    userId,
    wallets: wallets.length,
    found,
    processed,
    duration,
  });

  return { checked: wallets.length, found, processed };
};

export const getBuzzConversionRate = async (fiat: string) => {
  const cacheKey = `${REDIS_KEYS.CACHES.CRYPTO_CONVERSION_RATE}:${fiat}` as RedisKeyTemplateCache;
  return fetchThroughCache(
    cacheKey,
    async () => {
      // Throws while NowPayments is unavailable, so no null rate is cached for the TTL; the deposit
      // card renders a failed query as no rate.
      const estimate = await nowpaymentsCaller.getPriceEstimate({
        amount: 1,
        currency_from: 'usdcbase',
        currency_to: fiat,
      });

      if (!estimate?.estimated_amount) {
        return { fiat, rate: null, buzzPerUnit: null };
      }

      // estimated_amount = how many fiat units for 1 USDC
      // 1 USDC = 1000 Buzz, so 1000 Buzz costs estimated_amount in fiat
      const rate = parseFloat(String(estimate.estimated_amount));
      if (!rate || rate <= 0) {
        return { fiat, rate: null, buzzPerUnit: null };
      }
      return {
        fiat,
        rate,
        buzzPerUnit: Math.round(1000 / rate),
      };
    },
    { ttl: CacheTTL.hour * 3 }
  );
};

/** Add a 20% buffer to the minimum payment amount with a $0.05 floor */
const MIN_AMOUNT_BUFFER = 0.2;
const MIN_AMOUNT_FLOOR_USD = 0.05;

export const getMinAmount = async (currencyCode: string, fiat: string) => {
  const cacheKey =
    `${REDIS_KEYS.CACHES.CRYPTO_MIN_AMOUNT}:${currencyCode}:${fiat}` as RedisKeyTemplateCache;
  return fetchThroughCache(
    cacheKey,
    async () => {
      const result = await nowpaymentsCaller.getMinimumPaymentAmount({
        currency_from: currencyCode,
        currency_to: 'usdcbase',
        fiat_equivalent: fiat,
      });

      const rawMin = result?.min_amount ?? null;
      const rawFiat = result?.fiat_equivalent ?? null;

      return {
        minAmount: rawMin != null ? rawMin * (1 + MIN_AMOUNT_BUFFER) : null,
        fiatEquivalent:
          rawFiat != null
            ? Math.max(rawFiat * (1 + MIN_AMOUNT_BUFFER), MIN_AMOUNT_FLOOR_USD)
            : null,
      };
    },
    { ttl: CacheTTL.md }
  );
};
