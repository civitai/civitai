import * as z from 'zod';
import { isDepositComplete } from '~/server/common/chain-config';
import { dbRead } from '~/server/db/client';
import { dbKV } from '~/server/db/db-helpers';
import type { LateDepositReason } from '~/server/email/templates/openCryptoDepositDigest.email';
import nowpaymentsCaller from '~/server/http/nowpayments/nowpayments.caller';
import type { NOWPayments } from '~/server/http/nowpayments/nowpayments.schema';
import { getTransactionByExternalId } from '~/server/services/buzz.service';
import {
  HAND_PAID,
  HELD,
  manualPayinCreditExternalId,
  userIdFromOrderId,
} from '~/server/services/nowpayments-settle-decision';
import dayjs from '~/shared/utils/dayjs';

/** How far back the reconcile job lists payments by creation date. Older ones are late deposits. */
export const RECONCILE_LOOKBACK_HOURS = 72;

export const isLateDeposit = (createdAt: Date) =>
  dayjs.utc(createdAt).isBefore(dayjs.utc().subtract(RECONCILE_LOOKBACK_HOURS, 'hour'));

/**
 * `{ since, excluded }`: late deposits are credited only when NowPayments changed them after `since`
 * and their id is not in `excluded`. Without a valid record none are credited.
 */
export const LATE_DEPOSITS_KEY = 'nowpayments:late-deposits';
const lateDepositsRecord = z.object({
  since: z.iso.datetime().transform((value) => new Date(value)),
  excluded: z.array(z.number().int().positive()),
});

/** Payment ids whose IPN never arrived, so no CryptoDeposit row exists to poll. Kept out of the repo. */
export const WATCH_PAYMENT_IDS_KEY = 'nowpayments:watch-payment-ids';
/** Listed ids support has confirmed nobody paid by hand. */
export const WATCH_CREDIT_OK_KEY = 'nowpayments:watch-payment-ids-credit-ok';

const paymentIds = z.array(z.unknown()).transform((ids) => new Set(ids));

/** Who may be credited. Throws when a list cannot be read, so nothing is credited on a guess. */
export async function readLateDepositRules() {
  const [stored, watched, creditOk] = await Promise.all([
    dbKV.get<unknown>(LATE_DEPOSITS_KEY),
    dbKV.get<unknown>(WATCH_PAYMENT_IDS_KEY),
    dbKV.get<unknown>(WATCH_CREDIT_OK_KEY),
  ]);
  const record = stored == null ? null : lateDepositsRecord.parse(stored);
  const excluded = new Set(record?.excluded);
  const watchedIds = paymentIds.parse(watched ?? []);
  const creditOkIds = paymentIds.parse(creditOk ?? []);
  return {
    since: record?.since ?? null,
    excluded,
    isAwaitingOk: (id: number) => watchedIds.has(id) && !creditOkIds.has(id),
  };
}

const PAGE_SIZE = 100;
const MAX_PAGES = 10;

/**
 * Payments NowPayments changed since `since`. Its date filter covers creation only, so this pages
 * newest change first. One that changes meanwhile moves to the first page, for the next run to read.
 */
async function listChangedSince(since: Date, listUntil: number) {
  const payments = new Map<number, NOWPayments.CreatePaymentResponse>();
  for (let page = 0; page < MAX_PAGES && Date.now() < listUntil; page++) {
    const result = await nowpaymentsCaller.getListPayments({
      limit: PAGE_SIZE,
      page,
      sortBy: 'updated_at',
      orderBy: 'desc',
    });
    if (!result) throw new Error(`NP API returned error on page ${page} (sortBy=updated_at)`);

    const { data } = result;
    // Stopping at the first older payment is only right if the list really is newest first.
    if (data.some((p, i) => i > 0 && p.updated_at > data[i - 1].updated_at))
      throw new Error(`NP API page ${page} is not sorted by updated_at`);
    for (const payment of data)
      if (payment.updated_at >= since && !payments.has(Number(payment.payment_id)))
        payments.set(Number(payment.payment_id), payment);

    if (data.length < PAGE_SIZE || data[data.length - 1].updated_at < since)
      return { payments: [...payments.values()], complete: true };
  }
  return { payments: [...payments.values()], complete: false };
}

/** The member who owns each payment's deposit address, by address. */
export async function getDepositAddressOwners(
  payments: Pick<NOWPayments.CreatePaymentResponse, 'pay_address'>[]
) {
  if (!payments.length) return new Map<string, number>();
  const wallets = await dbRead.cryptoWallet.findMany({
    where: { wallet: { in: [...new Set(payments.map((p) => p.pay_address))] } },
    select: { wallet: true, userId: true },
  });
  return new Map(wallets.map((w) => [w.wallet, w.userId]));
}

export type LateDeposit = {
  payment: NOWPayments.CreatePaymentResponse;
  /** Why it must not be credited automatically; null when it may be. */
  reason: LateDepositReason | null;
};

/** A creditable deposit still unpaid after this long has been passed over by several runs. */
const OVERDUE_MINUTES = 60;

/**
 * Paid late deposits that NowPayments changed in the last `windowHours` and that nothing on our side
 * has settled. Reads only. `complete` is false when a limit or a failed lookup left some out.
 *
 * `forReport` adds what a person should see: deposits held for review, ones that could be credited
 * but have not been, excluded ones credited since, and newer payments to another member's address.
 */
export async function findLateDeposits({
  windowHours,
  listUntil,
  lookUpUntil,
  forReport = false,
}: {
  windowHours: number;
  /** Epoch ms after which no new NowPayments page is read. */
  listUntil: number;
  /** Epoch ms after which no new ledger lookup starts. */
  lookUpUntil: number;
  forReport?: boolean;
}): Promise<{ deposits: LateDeposit[]; complete: boolean }> {
  const rules = await readLateDepositRules();
  const windowStart = dayjs.utc().subtract(windowHours, 'hour').toDate();
  const since = rules.since && rules.since > windowStart ? rules.since : windowStart;
  const listing = await listChangedSince(since, listUntil);
  let { complete } = listing;

  // The last minute is left to the webhook.
  const settledBefore = dayjs.utc().subtract(1, 'minute').toDate();
  const overdueBefore = dayjs.utc().subtract(OVERDUE_MINUTES, 'minute').toDate();
  const paid = listing.payments.filter(
    (p) =>
      isDepositComplete(p.payment_status) &&
      (forReport || isLateDeposit(p.created_at)) &&
      p.updated_at <= settledBefore
  );
  if (!paid.length) return { deposits: [], complete };

  const [rows, owners] = await Promise.all([
    dbRead.cryptoDeposit.findMany({
      where: { paymentId: { in: paid.map((p) => BigInt(p.payment_id)) } },
      select: { paymentId: true, status: true, buzzCredited: true },
    }),
    getDepositAddressOwners(paid),
  ]);
  const rowById = new Map(rows.map((r) => [Number(r.paymentId), r]));

  const blockedBy = (payment: NOWPayments.CreatePaymentResponse): LateDepositReason | null => {
    const paymentId = Number(payment.payment_id);
    const userId = userIdFromOrderId(payment.order_id);
    const owner = owners.get(payment.pay_address);
    if (!userId) return 'no_member';
    if (rules.excluded.has(paymentId)) return 'excluded';
    if (rules.isAwaitingOk(paymentId)) return 'awaiting_ok';
    if (owner === undefined) return 'no_address_owner';
    if (owner !== userId) return 'other_address_owner';
    if (!rules.since) return 'not_started';
    return null;
  };

  const deposits: LateDeposit[] = [];
  for (const payment of paid) {
    const paymentId = Number(payment.payment_id);
    const late = isLateDeposit(payment.created_at);
    const row = rowById.get(paymentId);
    const settled = () => {
      if (forReport && rules.excluded.has(paymentId))
        deposits.push({ payment, reason: 'since_credited' });
    };
    if (row?.status === HAND_PAID || (row?.status === 'finished' && row.buzzCredited != null)) {
      settled();
      continue;
    }
    if (row?.status === HELD) {
      if (forReport && late) deposits.push({ payment, reason: 'held' });
      continue;
    }

    const reason = blockedBy(payment);
    // The creation-date sweep handles newer payments; only the ones it refuses need a person.
    if (!late && reason !== 'other_address_owner') continue;
    if (Date.now() >= lookUpUntil) {
      complete = false;
      break;
    }
    try {
      const credited =
        (await getTransactionByExternalId(`np-deposit-${paymentId}`)) ??
        (reason && payment.payin_hash
          ? await getTransactionByExternalId(manualPayinCreditExternalId(payment.payin_hash))
          : null);
      if (credited) {
        settled();
        continue;
      }
    } catch {
      complete = false;
      continue;
    }

    if (reason || !forReport) deposits.push({ payment, reason });
    else if (payment.updated_at <= overdueBefore) deposits.push({ payment, reason: 'overdue' });
  }
  return { deposits, complete };
}
