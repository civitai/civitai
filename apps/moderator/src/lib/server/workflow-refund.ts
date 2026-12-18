import {
  buzzApiStatusOf,
  refundExternalTransactionId,
  refundTransactionOnce,
  settleOrchestratorCredits,
  type RefundOnceDeps,
} from '@civitai/buzz';
import type { RefundAccount, RefundState } from '$lib/workflow-refund';
import { getBuzz } from './buzz';
import { logToAxiom } from './axiom';
import { recordWorkflowRefund } from './generation-output-history';
import type { ChargeLeg } from './user-workflows.service';

/**
 * Refunding a generation request's whole Buzz charge, leg by leg, each back to the account it came
 * from (the ledger reverses a transaction; nothing is converted). Each leg is refunded at most once:
 * the ledger files a refund under `refund-<transactionId>`, read before every refund
 * (`refundTransactionOnce` with `readLedgerFirst`), so a second call changes nothing.
 *
 * Mirrors the main app's App Blocks refund (`app-workflow-refund.service.ts`): a debit is refundable
 * only by a ledger id (a fund-paid leg records `fund-<id>`), and the orchestrator's own credits are
 * read by the same rule (`settleOrchestratorCredits`). Two moderators at once cannot pay twice (the
 * ledger keeps one refund per transaction); which of them made it is read back from the refund's
 * own `refundAttemptId`.
 */
const LEDGER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Plan = {
  accounts: RefundAccount[];
  /** The debits still to refund, by ledger id. */
  pending: { id: string; accountType: string; amount: number }[];
  blocked: string | null;
};

const buzzDeps = (): RefundOnceDeps => ({
  refund: (id, description, details) =>
    getBuzz().refundTransaction(id, { description, details: details ?? undefined }),
  readByExternalId: (externalId) => getBuzz().getTransactionByExternalId(externalId),
});

async function plan(legs: ChargeLeg[], deps: RefundOnceDeps): Promise<Plan | null> {
  const debits = legs.filter((l) => l.type === 'debit' && l.amount > 0);
  if (!debits.length) return null;
  const byAccount = new Map<string, RefundAccount>();
  const account = (accountType: string) => {
    let row = byAccount.get(accountType);
    if (!row)
      byAccount.set(
        accountType,
        (row = { accountType, charged: 0, refunded: 0, refundedAt: null })
      );
    return row;
  };
  for (const d of debits) account(d.accountType).charged += d.amount;
  // The orchestrator's own credits (a failed or canceled step), by the rule the main app's App
  // Blocks refund uses: an account credited exactly its charge is settled; any other credit blocks.
  const { settled, unsettled } = settleOrchestratorCredits(
    debits,
    legs.filter((l) => l.type === 'credit')
  );
  for (const colour of settled) account(colour).refunded = account(colour).charged;
  let blocked: string | null = null;
  for (const u of unsettled) {
    if (byAccount.has(u.accountType))
      account(u.accountType).refunded = Math.min(u.credited, u.debited);
    blocked = `The orchestrator already gave back ${u.credited} of the ${u.debited} ${u.accountType} Buzz, so it is not a whole charge to refund.`;
  }
  const pending: Plan['pending'] = [];
  for (const d of debits) {
    if (settled.has(d.accountType) || unsettled.some((u) => u.accountType === d.accountType))
      continue;
    if (!d.id || !LEDGER_ID.test(d.id)) {
      blocked ??= 'Part of it was paid from a fund, which has no ledger transaction to reverse.';
      continue;
    }
    const row = account(d.accountType);
    const refund = (await deps.readByExternalId(refundExternalTransactionId(d.id))) as {
      date?: string;
    } | null;
    if (refund) {
      row.refunded += d.amount;
      row.refundedAt = refund.date ?? row.refundedAt;
    } else pending.push({ id: d.id, accountType: d.accountType, amount: d.amount });
  }
  return { accounts: [...byAccount.values()], pending, blocked };
}

/** What the request view shows: charged and refunded per account, and whether a refund is offered. */
export async function getRefundState(
  legs: ChargeLeg[],
  deps: RefundOnceDeps = buzzDeps()
): Promise<RefundState> {
  try {
    const p = await plan(legs, deps);
    if (!p) return { kind: 'none' };
    return {
      kind: 'ready',
      accounts: p.accounts,
      refunded: !p.pending.length && !p.blocked,
      blocked: p.blocked,
    };
  } catch (e) {
    console.error('[workflow-refund] ledger read failed', e);
    return { kind: 'unknown', error: 'The Buzz ledger could not be asked whether it is refunded.' };
  }
}

export type RefundResult =
  | { ok: true; refunded: Record<string, number>; alreadyRefunded: boolean }
  | { ok: false; status: number; error: string; refunded: Record<string, number> };

/**
 * Refunds every leg not yet refunded, and records what THIS call gave back in the moderation history.
 * A leg that fails leaves the others refunded; the result says which part landed.
 */
export async function refundWorkflow(
  input: {
    moderatorId: number;
    ownerId: number;
    workflowId: string;
    reason: string;
    legs: ChargeLeg[];
    /** What asked for it, for the log: the request view's form, or a dispute's overturn. */
    via?: 'request' | 'dispute';
  },
  deps: RefundOnceDeps = buzzDeps()
): Promise<RefundResult> {
  const result = await runRefund(input, deps);
  // Every refund, from every caller: the refund-volume alert reads this event.
  void logToAxiom({
    name: 'generation-workflow-refund',
    type: result.ok ? 'info' : 'warning',
    moderatorId: input.moderatorId,
    workflowId: input.workflowId,
    status: result.ok ? 200 : result.status,
    payload: { refunded: result.refunded, via: input.via ?? 'request' },
  });
  return result;
}

async function runRefund(
  input: {
    moderatorId: number;
    ownerId: number;
    workflowId: string;
    reason: string;
    legs: ChargeLeg[];
  },
  deps: RefundOnceDeps = buzzDeps()
): Promise<RefundResult> {
  let p: Plan | null;
  try {
    p = await plan(input.legs, deps);
  } catch (e) {
    console.error('[workflow-refund] ledger read failed', e);
    return { ok: false, status: 503, error: 'The Buzz ledger could not be asked.', refunded: {} };
  }
  if (!p) return { ok: false, status: 409, error: 'This request charged no Buzz.', refunded: {} };
  if (p.blocked) return { ok: false, status: 409, error: p.blocked, refunded: {} };
  if (!p.pending.length) return { ok: true, refunded: {}, alreadyRefunded: true };

  const refunded: Record<string, number> = {};
  const failures: string[] = [];
  // A charge the ledger does not know is not a failure worth retrying: this app is asking another
  // environment's ledger than the one the orchestrator charged.
  let unknownToLedger = false;
  // Which refund on the ledger is THIS call's: a repeat answered 200, or a retry after a lost answer
  // answered 409, says nothing about who made it. Its details carry this, read back after the call.
  const attemptId = crypto.randomUUID();
  for (const leg of p.pending) {
    try {
      const { created } = await refundTransactionOnce(
        deps,
        leg.id,
        'Refund: generation (moderator)',
        // `workflowId` lets the user's transaction history net the refund against the charge.
        {
          workflowId: input.workflowId,
          moderatorRefund: true,
          moderatorId: input.moderatorId,
          reason: input.reason,
          refundAttemptId: attemptId,
        },
        { readLedgerFirst: true }
      );
      if (await isOurs(deps, leg.id, attemptId, created))
        refunded[leg.accountType] = (refunded[leg.accountType] ?? 0) + leg.amount;
    } catch (e) {
      console.error('[workflow-refund] refund failed', e);
      failures.push(leg.accountType);
      if (buzzApiStatusOf(e) === 404) unknownToLedger = true;
    }
  }

  if (Object.keys(refunded).length) await recordWorkflowRefund({ ...input, refunded });
  if (failures.length)
    return {
      ok: false,
      status: 502,
      error: unknownToLedger
        ? 'The Buzz ledger has no such transaction. Is BUZZ_ENDPOINT the right environment?'
        : `The Buzz service did not refund the ${failures.join(', ')} charge; try again.`,
      refunded,
    };
  return { ok: true, refunded, alreadyRefunded: !Object.keys(refunded).length };
}

/**
 * Whether the refund now on the ledger for `transactionId` is the one this call made. By its
 * `refundAttemptId`; when the ledger row carries no details, or cannot be read back, by what the
 * call itself was told.
 */
async function isOurs(
  deps: RefundOnceDeps,
  transactionId: string,
  attemptId: string,
  created: boolean
): Promise<boolean> {
  try {
    const row = (await deps.readByExternalId(refundExternalTransactionId(transactionId))) as {
      details?: { refundAttemptId?: unknown } | null;
    } | null;
    const recorded = row?.details?.refundAttemptId;
    return typeof recorded === 'string' ? recorded === attemptId : created;
  } catch (e) {
    console.error('[workflow-refund] refund read-back failed', e);
    return created;
  }
}
