import * as z from 'zod';
import { isDepositComplete } from '~/server/common/chain-config';
import { dbRead } from '~/server/db/client';
import { dbKV } from '~/server/db/db-helpers';
import type { LateDepositReason } from '~/server/email/templates/openCryptoDepositDigest.email';
import nowpaymentsCaller from '~/server/http/nowpayments/nowpayments.caller';
import type { NOWPayments } from '~/server/http/nowpayments/nowpayments.schema';
import { getTransactionByExternalId } from '~/server/services/buzz.service';
import { HAND_PAID, HELD, userIdFromOrderId } from '~/server/services/nowpayments-settle-decision';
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

const PAGE_SIZE = 100;
const MAX_PAGES = 10;

/**
 * Payments NowPayments changed since `since`. Its date filter covers creation only, so this pages
 * newest change first. One that changes meanwhile moves to the first page, for the next run to read.
 */
async function listChangedSince(since: Date, deadline: number) {
  const payments = new Map<number, NOWPayments.CreatePaymentResponse>();
  for (let page = 0; page < MAX_PAGES && Date.now() < deadline; page++) {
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

/**
 * Paid late deposits that NowPayments changed in the last `windowHours` and that nothing on our side
 * has settled. Reads only. `complete` is false when a limit or a failed lookup left some out.
 */
export async function findLateDeposits({
  windowHours,
  deadline,
}: {
  windowHours: number;
  /** Epoch ms after which no new NowPayments page or ledger lookup starts. */
  deadline: number;
}): Promise<{ deposits: LateDeposit[]; complete: boolean; recordError?: string }> {
  const stored = await dbKV.get<unknown>(LATE_DEPOSITS_KEY);
  const parsed = lateDepositsRecord.safeParse(stored);
  const record = parsed.success ? parsed.data : null;
  const recordError = stored != null && !record ? 'late-deposits record is invalid' : undefined;

  const windowStart = dayjs.utc().subtract(windowHours, 'hour').toDate();
  const since = record && record.since > windowStart ? record.since : windowStart;
  const listing = await listChangedSince(since, deadline);
  let { complete } = listing;

  // The last minute is left to the webhook.
  const settledBefore = dayjs.utc().subtract(1, 'minute').toDate();
  const late = listing.payments.filter(
    (p) =>
      isDepositComplete(p.payment_status) &&
      isLateDeposit(p.created_at) &&
      p.updated_at <= settledBefore
  );
  if (!late.length) return { deposits: [], complete, recordError };

  const [rows, owners] = await Promise.all([
    dbRead.cryptoDeposit.findMany({
      where: {
        paymentId: { in: late.map((p) => BigInt(p.payment_id)) },
        status: { in: ['finished', HELD, HAND_PAID] },
      },
      select: { paymentId: true },
    }),
    getDepositAddressOwners(late),
  ]);
  const settled = new Set(rows.map((r) => Number(r.paymentId)));
  const excluded = new Set(record?.excluded);

  const deposits: LateDeposit[] = [];
  for (const payment of late) {
    const paymentId = Number(payment.payment_id);
    if (settled.has(paymentId)) continue;
    if (Date.now() >= deadline) {
      complete = false;
      break;
    }
    try {
      if (await getTransactionByExternalId(`np-deposit-${paymentId}`)) continue;
    } catch {
      complete = false;
      continue;
    }

    const userId = userIdFromOrderId(payment.order_id);
    const owner = owners.get(payment.pay_address);
    const reason: LateDepositReason | null = !userId
      ? 'no_member'
      : excluded.has(paymentId)
      ? 'excluded'
      : owner === undefined
      ? 'no_address_owner'
      : owner !== userId
      ? 'other_address_owner'
      : !record
      ? 'not_started'
      : null;
    deposits.push({ payment, reason });
  }
  return { deposits, complete, recordError };
}
