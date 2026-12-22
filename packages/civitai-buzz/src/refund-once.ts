import { buzzApiStatusOf } from './client';

/**
 * The external id the Buzz ledger files a transaction's refund under. The ledger chooses it, not
 * the caller: every read of "is this transaction refunded" looks it up by this id.
 */
export const refundExternalTransactionId = (transactionId: string): string =>
  `refund-${transactionId}`;

/** What `refundTransactionOnce` needs from the caller's Buzz client (each app wraps its own). */
export type RefundOnceDeps = {
  refund: (
    transactionId: string,
    description?: string,
    details?: Record<string, unknown>
  ) => Promise<{ transactionId: string }>;
  /** The ledger row under an external id, or null. */
  readByExternalId: (externalId: string) => Promise<unknown>;
};

/** Whether a failed refund was a 409 for a refund that IS on the ledger: done, not an error. */
export async function isConflictWithRefundOnLedger(
  error: unknown,
  transactionId: string,
  readByExternalId: RefundOnceDeps['readByExternalId']
): Promise<boolean> {
  if (buzzApiStatusOf(error) !== 409) return false;
  return !!(await readByExternalId(refundExternalTransactionId(transactionId)));
}

/**
 * Refunds one transaction, treating "already refunded" as done. Buzz may answer a repeat refund 200
 * or 409, and the client's own retry after a lost response gets the same 409. A 409 counts as done
 * only when `refund-<transactionId>` is on the ledger, so any other conflict still throws.
 *
 * `created` says whether THIS call made the refund. A 409 with the refund on the ledger is `false`.
 * Because a repeat can also answer 200, a caller that must not count someone else's refund passes
 * `readLedgerFirst`: the ledger is read before the call, and a refund already there is returned as
 * `created: false` without calling Buzz.
 */
export async function refundTransactionOnce(
  deps: RefundOnceDeps,
  transactionId: string,
  description?: string,
  details?: Record<string, unknown>,
  opts?: { readLedgerFirst?: boolean }
): Promise<{ transactionId: string; created: boolean }> {
  if (
    opts?.readLedgerFirst &&
    (await deps.readByExternalId(refundExternalTransactionId(transactionId)))
  )
    return { transactionId, created: false };
  try {
    const result = await deps.refund(transactionId, description, details);
    return { ...result, created: true };
  } catch (error) {
    if (!(await isConflictWithRefundOnLedger(error, transactionId, deps.readByExternalId)))
      throw error;
    return { transactionId, created: false };
  }
}
