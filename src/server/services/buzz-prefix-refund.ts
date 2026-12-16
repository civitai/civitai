import type { BuzzReadOptions, BuzzWriteOptions } from '@civitai/buzz';
import type { RefundMultiAccountTransactionInput } from '~/server/schema/buzz.schema';
import {
  getMultiAccountTransactionsByPrefix,
  getTransactionByExternalId,
  refundMultiAccountTransaction,
  refundTransaction,
} from '~/server/services/buzz.service';
import { getBuzzApiStatus } from '~/server/utils/buzz-error';
import { refundExternalTransactionId } from '~/server/services/buzz-refund-id';

export type PrefixRefundResult = {
  /** Legs this call reversed, and the Buzz they returned. */
  refundedLegs: number;
  refundedAmount: number;
  /** Legs an earlier attempt had already reversed. */
  alreadyRefundedLegs: number;
};

/**
 * Reverses every transaction under `externalTransactionIdPrefix`, and throws unless each one ends
 * up with a refund. A prefix matching nothing returns zeros.
 *
 * The prefix refund is all-or-nothing: it answers 409 when ANY leg already has a refund and then
 * reverses none of the others. So a 409 is not "done": the legs are listed, and each one still
 * missing its `refund-<transactionId>` is reversed on its own.
 *
 * `opts` bounds each ledger call, for a caller holding a charge-key lock: `refund` every refund,
 * `read` every lookup.
 */
export async function refundAllLegsByPrefix(
  input: RefundMultiAccountTransactionInput,
  opts?: PrefixRefundOptions
): Promise<PrefixRefundResult> {
  try {
    const { refundedTransactions } = await (opts?.refund
      ? refundMultiAccountTransaction(input, opts.refund)
      : refundMultiAccountTransaction(input));
    return {
      refundedLegs: refundedTransactions.length,
      refundedAmount: refundedTransactions.reduce((total, leg) => total + leg.amount, 0),
      alreadyRefundedLegs: 0,
    };
  } catch (error) {
    const status = getBuzzApiStatus(error);
    if (status === 404) return { refundedLegs: 0, refundedAmount: 0, alreadyRefundedLegs: 0 };
    if (status !== 409) throw error;
  }
  return refundMissingLegs(input, opts);
}

export type PrefixRefundOptions = { refund?: BuzzWriteOptions; read?: BuzzReadOptions };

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
  transactionId: string,
  description?: string,
  details?: MixedObject,
  opts?: { readLedgerFirst?: boolean }
): Promise<{ transactionId: string; created: boolean }> {
  if (
    opts?.readLedgerFirst &&
    (await getTransactionByExternalId(refundExternalTransactionId(transactionId)))
  )
    return { transactionId, created: false };
  try {
    const result = await refundTransaction(transactionId, description, details);
    return { ...result, created: true };
  } catch (error) {
    if (!(await isConflictWithRefundOnLedger(error, transactionId))) throw error;
    return { transactionId, created: false };
  }
}

async function isConflictWithRefundOnLedger(
  error: unknown,
  transactionId: string,
  read?: BuzzReadOptions
) {
  if (getBuzzApiStatus(error) !== 409) return false;
  const refundId = refundExternalTransactionId(transactionId);
  return !!(await (read
    ? getTransactionByExternalId(refundId, read)
    : getTransactionByExternalId(refundId)));
}

type PrefixLeg = Awaited<ReturnType<typeof getMultiAccountTransactionsByPrefix>>[number];

export type PrefixRefundState = { reversed: PrefixLeg[]; missing: PrefixLeg[] };

/**
 * Read-only: splits the transactions under a prefix by whether each already has its refund.
 * `opts` bounds both reads; a caller holding a lock while it waits needs them to end.
 */
export async function getPrefixRefundState(
  externalTransactionIdPrefix: string,
  opts?: BuzzReadOptions
): Promise<PrefixRefundState> {
  // Without opts each call is exactly as before, so existing callers see no change.
  const state: PrefixRefundState = { reversed: [], missing: [] };
  const legs = opts
    ? await getMultiAccountTransactionsByPrefix(externalTransactionIdPrefix, opts)
    : await getMultiAccountTransactionsByPrefix(externalTransactionIdPrefix);
  for (const leg of legs) {
    const refundId = refundExternalTransactionId(leg.transactionId);
    const refund = opts
      ? await getTransactionByExternalId(refundId, opts)
      : await getTransactionByExternalId(refundId);
    (refund ? state.reversed : state.missing).push(leg);
  }
  return state;
}

async function refundMissingLegs(
  { externalTransactionIdPrefix, description, details }: RefundMultiAccountTransactionInput,
  opts?: PrefixRefundOptions
): Promise<PrefixRefundResult> {
  const { reversed, missing } = await (opts?.read
    ? getPrefixRefundState(externalTransactionIdPrefix, opts.read)
    : getPrefixRefundState(externalTransactionIdPrefix));
  const legCount = reversed.length + missing.length;
  if (legCount === 0)
    throw new Error(
      `Buzz refused the refund of ${externalTransactionIdPrefix} as a conflict but lists no transactions under it`
    );

  const result: PrefixRefundResult = {
    refundedLegs: 0,
    refundedAmount: 0,
    alreadyRefundedLegs: reversed.length,
  };
  const failures: string[] = [];
  for (const leg of missing) {
    try {
      await (opts?.refund
        ? refundTransaction(leg.transactionId, description, details, opts.refund)
        : refundTransaction(leg.transactionId, description, details));
      result.refundedLegs++;
      result.refundedAmount += leg.amount;
    } catch (error) {
      let settled: boolean;
      try {
        // Another attempt reversed this leg between the lookup and the refund.
        settled = await isConflictWithRefundOnLedger(error, leg.transactionId, opts?.read);
      } catch (lookupError) {
        failures.push(
          `${leg.transactionId}: ${messageOf(error)}, and its refund lookup failed: ${messageOf(
            lookupError
          )}`
        );
        continue;
      }
      if (settled) result.alreadyRefundedLegs++;
      else failures.push(`${leg.transactionId}: ${messageOf(error)}`);
    }
  }

  if (failures.length > 0)
    throw new Error(
      `Refund of ${externalTransactionIdPrefix} left ${
        failures.length
      } of ${legCount} transactions unreversed (${failures.join('; ')})`
    );
  return result;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
