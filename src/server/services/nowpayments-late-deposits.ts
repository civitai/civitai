import * as z from 'zod';
import { isDepositComplete } from '~/server/common/chain-config';
import { dbRead } from '~/server/db/client';
import { dbKV } from '~/server/db/db-helpers';
import {
  LATE_DEPOSIT_REASONS,
  type LateDepositReason,
} from '~/server/email/templates/openCryptoDepositDigest.email';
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

const ids = z.array(z.number().int().positive()).transform((values) => new Set(values));
const date = z.iso.datetime().transform((value) => new Date(value));

/**
 * Written by hand. The late job credits only deposits NowPayments changed after `since`; the other
 * paths do not check it.
 * `excluded` ids are left for a person and listed in the digest; `dismissed` ones are not listed.
 * The late job does nothing without this record. Once a run has completed, moving `since` earlier
 * lists no older payments, as the job reads back only to an hour before LATE_PROGRESS_KEY's
 * `readTo`. It does let through those already on the open list that changed after the new start.
 */
export const LATE_DEPOSITS_KEY = 'nowpayments:late-deposits';
const lateDepositsRecord = z.object({
  since: date,
  excluded: ids,
  dismissed: ids.optional(),
});

/** Payment ids whose IPN never arrived, so no CryptoDeposit row exists to poll. Kept out of the repo. */
export const WATCH_PAYMENT_IDS_KEY = 'nowpayments:watch-payment-ids';
/** Listed ids support has confirmed nobody paid by hand. */
export const WATCH_CREDIT_OK_KEY = 'nowpayments:watch-payment-ids-credit-ok';

/** The hand-written record, empty when unset. Throws when it cannot be read or is invalid. */
export async function readLateDepositRecord() {
  const stored = await dbKV.get<unknown>(LATE_DEPOSITS_KEY);
  const record = stored == null ? null : lateDepositsRecord.parse(stored);
  return {
    since: record?.since ?? null,
    excluded: record?.excluded ?? new Set<number>(),
    dismissed: record?.dismissed ?? new Set<number>(),
  };
}

/** Who may be credited. Throws when a list cannot be read, so nothing is credited on a guess. */
export async function readLateDepositRules() {
  const [record, watched, creditOk] = await Promise.all([
    readLateDepositRecord(),
    dbKV.get<unknown>(WATCH_PAYMENT_IDS_KEY),
    dbKV.get<unknown>(WATCH_CREDIT_OK_KEY),
  ]);
  const watchedIds = ids.parse(watched ?? []);
  const creditOkIds = ids.parse(creditOk ?? []);
  return {
    ...record,
    isAwaitingOk: (id: number) => watchedIds.has(id) && !creditOkIds.has(id),
  };
}
type LateDepositRules = Awaited<ReturnType<typeof readLateDepositRules>>;

/**
 * Written only by the late job. `readTo` is when the last complete listing started; `unread` is the
 * period a later run could not finish. `open` holds every payment found and not settled: an entry
 * leaves it only when settled or dismissed, never by age.
 */
export const LATE_PROGRESS_KEY = 'nowpayments:late-deposits-progress';
const lateProgressRecord = z.object({
  readTo: date.nullable(),
  unread: z.object({ from: date, to: date }).nullable(),
  /** When a row with no usable payment id was last listed: it cannot go on `open`. */
  unidentifiedAt: date.nullish(),
  open: z.array(
    z.object({
      paymentId: z.number().int().positive(),
      status: z.string(),
      reason: z.enum(LATE_DEPOSIT_REASONS),
      checkedAt: date,
    })
  ),
});
export type LateProgress = z.infer<typeof lateProgressRecord>;

export async function readLateProgress(): Promise<LateProgress> {
  const stored = await dbKV.get<unknown>(LATE_PROGRESS_KEY);
  return stored == null
    ? { readTo: null, unread: null, unidentifiedAt: null, open: [] }
    : lateProgressRecord.parse(stored);
}

/** One write, so the point can never move without the list of what was found on the way. */
export const saveLateProgress = (progress: LateProgress) => dbKV.set(LATE_PROGRESS_KEY, progress);

/**
 * Written only by the reconcile job, whole, on each run: the paid payments it refused because the
 * order names no member, or not the address owner. The late job copies them onto its open list.
 */
export const REFUSED_DEPOSITS_KEY = 'nowpayments:refused-deposits';
const refusedRecord = z.array(
  z.object({ paymentId: z.number().int().positive(), status: z.string() })
);
type RefusedDeposit = z.infer<typeof refusedRecord>[number];

export const saveRefusedDeposits = (refused: RefusedDeposit[]) =>
  dbKV.set(REFUSED_DEPOSITS_KEY, refused);
export const readRefusedDeposits = async () =>
  refusedRecord.parse((await dbKV.get<unknown>(REFUSED_DEPOSITS_KEY)) ?? []);

/**
 * One record per excluded payment a member's own check skipped, so that members checking at the same
 * time never overwrite each other. The digest lists each until it is settled or dismissed.
 */
export const MEMBER_ASKED_KEY_PREFIX = 'nowpayments:member-asked:';
const memberAskedRecord = z.object({ status: z.string(), payinHash: z.string().optional() });

export const saveMemberAsked = (payment: NOWPayments.CreatePaymentResponse) =>
  dbKV.set(`${MEMBER_ASKED_KEY_PREFIX}${Number(payment.payment_id)}`, {
    status: payment.payment_status,
    payinHash: payment.payin_hash ?? undefined,
  });

export async function readMemberAsked() {
  const records = await dbRead.keyValue.findMany({
    where: { key: { startsWith: MEMBER_ASKED_KEY_PREFIX } },
  });
  return records.map(({ key, value }) => ({
    paymentId: Number(key.slice(MEMBER_ASKED_KEY_PREFIX.length)),
    status: 'unknown',
    ...memberAskedRecord.safeParse(value).data,
  }));
}

/**
 * A row that cannot be used, as far as it can be read: the id puts it on the open list. Without one,
 * the other fields are what a person has to find the payment by.
 */
const unreadableRow = z.object({
  payment_id: z.coerce.number().int().positive().nullable().catch(null),
  payment_status: z.string().catch('unknown'),
  updated_at: z.coerce.date().nullish().catch(null),
  order_id: z.string().nullish().catch(null),
  pay_address: z.string().nullish().catch(null),
  payin_hash: z.string().nullish().catch(null),
});

const PAGE_SIZE = 500;
/** The caller's default leaves too little room: a page sorted by last change is slow to produce. */
const PAGE_TIMEOUT_MS = 4 * 60 * 1000;

/**
 * Paid late deposits NowPayments changed since `since`, newest change first. Its date filter covers
 * creation only. One that changes meanwhile moves to the first page, for the next run to read.
 * `complete` is false when time or an error stopped it before `since`; `readBackTo` is how far it got.
 */
export async function listLateDeposits(since: Date, listUntil: number) {
  const startedAt = new Date();
  const dateTo = dayjs.utc(startedAt).subtract(RECONCILE_LOOKBACK_HOURS, 'hour').toISOString();
  // The last minute is left to the webhook; the next run reads it again.
  const settledBefore = dayjs.utc(startedAt).subtract(1, 'minute').toDate();
  const payments = new Map<number, NOWPayments.CreatePaymentResponse>();
  const unreadable = new Map<number, string>();
  const unidentified: z.infer<typeof unreadableRow>[] = [];
  const keepUnreadable = (row: unknown) => {
    const parsed = unreadableRow.safeParse(row).data ?? unreadableRow.parse({});
    const { payment_id, payment_status, updated_at } = parsed;
    const closedUnpaid = payment_status !== 'unknown' && !isDepositComplete(payment_status);
    if (closedUnpaid || (updated_at?.getTime() && updated_at < since)) return;
    if (payment_id) unreadable.set(payment_id, payment_status);
    else unidentified.push(parsed);
  };
  let readBackTo = startedAt;
  let pages = 0;
  const result = (complete: boolean, error?: string) => ({
    startedAt,
    payments: [...payments.values()],
    unreadable: [...unreadable].map(([paymentId, status]) => ({ paymentId, status })),
    unidentified,
    complete,
    readBackTo,
    pages,
    error,
  });

  while (Date.now() < listUntil) {
    try {
      const page = await nowpaymentsCaller.getListPayments(
        { limit: PAGE_SIZE, page: pages, sortBy: 'updated_at', orderBy: 'desc', dateTo },
        { timeout: PAGE_TIMEOUT_MS, onUnreadable: keepUnreadable }
      );
      if (!page) throw new Error(`NP API returned error on page ${pages} (sortBy=updated_at)`);
      // Older payments always lie before `since`, so an empty page is a fault, never the end.
      if (!page.data.length) throw new Error(`NP API page ${pages} is empty`);
      // The schema lets through a null date, as 1970, and an id that is no number.
      const data = page.data.filter((payment) => {
        const usable = Number(payment.payment_id) > 0 && payment.updated_at.getTime() > 0;
        if (!usable) keepUnreadable(payment);
        return usable;
      });
      // Stopping at the first older payment is only right if the list really is newest first.
      if (data.some((p, i) => i > 0 && p.updated_at > data[i - 1].updated_at))
        throw new Error(`NP API page ${pages} is not sorted by updated_at`);
      pages++;

      for (const payment of data)
        if (
          payment.updated_at >= since &&
          payment.updated_at <= settledBefore &&
          isDepositComplete(payment.payment_status) &&
          isLateDeposit(payment.created_at) &&
          !payments.has(Number(payment.payment_id))
        )
          payments.set(Number(payment.payment_id), payment);

      // Not `data.length < PAGE_SIZE`: a smaller cap on NowPayments' side would look like the end.
      const oldest = data.at(-1)?.updated_at;
      if (oldest && oldest < since) return result(true);
      readBackTo = oldest ?? readBackTo;
    } catch (e) {
      return result(false, e instanceof Error ? e.message : String(e));
    }
  }
  return result(false);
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

/**
 * Whether our own records already settle a payment. An excluded one credited anyway stays listed for
 * a person to check. Throws when the ledger cannot be read.
 */
export async function settledState(
  paymentId: number,
  { excluded }: Pick<LateDepositRules, 'excluded'>,
  payinHash?: string | null
): Promise<'settled' | 'since_credited' | 'held' | null> {
  const row = await dbRead.cryptoDeposit.findUnique({
    where: { paymentId: BigInt(paymentId) },
    select: { status: true, buzzCredited: true },
  });
  if (row?.status === HAND_PAID) return 'settled';
  if (
    (row?.status === 'finished' && row.buzzCredited != null) ||
    (await getTransactionByExternalId(`np-deposit-${paymentId}`))
  )
    return excluded.has(paymentId) ? 'since_credited' : 'settled';
  if (payinHash && (await getTransactionByExternalId(manualPayinCreditExternalId(payinHash))))
    return 'settled';
  return row?.status === HELD ? 'held' : null;
}

/** What to do with a paid late deposit: nothing more, credit it, or leave it for a person and why. */
export async function assessLateDeposit(
  payment: NOWPayments.CreatePaymentResponse,
  rules: LateDepositRules
): Promise<'settled' | 'credit' | LateDepositReason> {
  const paymentId = Number(payment.payment_id);
  const state = await settledState(paymentId, rules, payment.payin_hash);
  if (state) return state;

  const userId = userIdFromOrderId(payment.order_id);
  if (!userId) return 'no_member';
  if (rules.excluded.has(paymentId)) return 'excluded';
  if (rules.isAwaitingOk(paymentId)) return 'awaiting_ok';
  const owner = (await getDepositAddressOwners([payment])).get(payment.pay_address);
  if (owner === undefined) return 'no_address_owner';
  return owner === userId ? 'credit' : 'other_address_owner';
}
