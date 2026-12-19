import {
  buzzApiStatusOf,
  refundExternalTransactionId,
  settleOrchestratorCredits,
  type BuzzAccountType,
  type RefundOnceDeps,
} from '@civitai/buzz';
import { customRefundAmountError, refundAmounts } from '$lib/refund-amounts';
import type { RefundAccount, RefundState } from '$lib/workflow-refund';
import { getBuzz } from './buzz';
import { logToAxiom } from './axiom';
import { recordWorkflowRefund, refundAccountsRecorded } from './generation-output-history';
import type { ChargeLeg } from './user-workflows.service';

/**
 * Refunding all or part of a generation request's Buzz charge, each account's part back to that
 * account. Every refund made here is a ledger credit (a `Refund` from the central account, carrying
 * `details.workflowId` so the user's history pairs it with the charge), filed under
 * `generation-refund:<workflowId>:<account>:<n>`, where `n` counts that account's earlier credits.
 *
 * What is left per account is the charge less the orchestrator's own credits (a failed or canceled
 * step), any whole-leg reversal made before credits (`refund-<transactionId>`), and every credit
 * already filed. A refund never sends more than that. Two refunds at once pick the same `n`; the
 * Buzz service keeps one row per external id, so the second is refused and changes nothing: the sum
 * of all refunds on a request never passes its charge.
 *
 * Mirrors the main app's App Blocks refund (`app-workflow-refund.service.ts`) in what it will not
 * refund: a leg with no ledger id (a fund-paid one records `fund-<id>`), or an account the orchestrator
 * already part-credited (`settleOrchestratorCredits`). Which credit is this call's is read back from
 * its own `refundAttemptId`.
 */
const LEDGER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CENTRAL_ACCOUNT_ID = 0;
const REFUND_TRANSACTION_TYPE = 7;
/** More credits than any request is refunded in; the read stops here rather than run on. */
const MAX_CREDITS = 50;

export const refundCreditExternalId = (workflowId: string, accountType: string, n: number) =>
  `generation-refund:${workflowId}:${accountType.toLowerCase()}:${n}`;

type Credit = { accountType: string; n: number; amount: number; details: Record<string, unknown> };

type Plan = {
  accounts: RefundAccount[];
  /** Credits already on the ledger, per account in order. */
  credits: Credit[];
  blocked: string | null;
};

export type RefundDeps = RefundOnceDeps & {
  /** A ledger credit to the request's owner. */
  credit: (input: {
    externalTransactionId: string;
    toAccountId: number;
    accountType: string;
    amount: number;
    description: string;
    details: Record<string, unknown>;
  }) => Promise<unknown>;
};

const buzzDeps = (): RefundDeps => ({
  refund: (id, description, details) =>
    getBuzz().refundTransaction(id, { description, details: details ?? undefined }),
  readByExternalId: (externalId) => getBuzz().getTransactionByExternalId(externalId),
  credit: (input) =>
    getBuzz().createTransaction(
      {
        externalTransactionId: input.externalTransactionId,
        fromAccountId: CENTRAL_ACCOUNT_ID,
        fromAccountType: 'yellow',
        toAccountId: input.toAccountId,
        toAccountType: input.accountType.toLowerCase() as BuzzAccountType,
        type: REFUND_TRANSACTION_TYPE,
        amount: input.amount,
        description: input.description,
        details: input.details,
      },
      // A credit is not re-sent blind: its outcome is read back by its external id.
      { retries: 0 }
    ),
});

async function plan(
  workflowId: string,
  legs: ChargeLeg[],
  deps: RefundOnceDeps
): Promise<Plan | null> {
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
  for (const d of debits) {
    if (settled.has(d.accountType) || unsettled.some((u) => u.accountType === d.accountType))
      continue;
    if (!d.id || !LEDGER_ID.test(d.id)) {
      blocked ??= 'Part of it was paid from a fund, which has no ledger transaction to reverse.';
      continue;
    }
    // A whole-leg reversal made before refunds were credits.
    const reversal = (await deps.readByExternalId(refundExternalTransactionId(d.id))) as {
      date?: string;
    } | null;
    if (reversal) {
      const row = account(d.accountType);
      row.refunded += d.amount;
      row.refundedAt = reversal.date ?? row.refundedAt;
    }
  }
  const credits: Credit[] = [];
  for (const row of byAccount.values()) {
    for (let n = 1; n <= MAX_CREDITS; n++) {
      const found = (await deps.readByExternalId(
        refundCreditExternalId(workflowId, row.accountType, n)
      )) as { date?: string; amount?: number; details?: Record<string, unknown> | null } | null;
      if (!found) break;
      const amount = Math.abs(Number(found.amount) || 0);
      credits.push({ accountType: row.accountType, n, amount, details: found.details ?? {} });
      row.refunded += amount;
      row.refundedAt = found.date ?? row.refundedAt;
    }
    row.refunded = Math.min(row.refunded, row.charged);
  }
  return { accounts: [...byAccount.values()], credits, blocked };
}

/** What the request view shows: charged and refunded per account, and whether a refund is offered. */
export async function getRefundState(
  workflowId: string,
  legs: ChargeLeg[],
  deps: RefundOnceDeps = buzzDeps()
): Promise<RefundState> {
  try {
    const p = await plan(workflowId, legs, deps);
    if (!p) return { kind: 'none' };
    return {
      kind: 'ready',
      accounts: p.accounts,
      refunded: !p.blocked && p.accounts.every((a) => a.refunded >= a.charged),
      blocked: p.blocked,
      byDecision: Object.fromEntries(
        [...new Set(p.credits.map((c) => c.details.idempotencyKey))]
          .filter((key): key is string => typeof key === 'string')
          .map((key) => {
            const credit = p.credits.find((c) => c.details.idempotencyKey === key);
            const request = (credit?.details.refundRequest as RefundRequest | undefined) ?? {
              kind: 'whole',
            };
            const { paid, owed } = decisionParts(p, key, request);
            const refunded = Object.values(paid).reduce((t, n) => t + n, 0);
            return [key, { refunded, finished: !Object.keys(owed).length }];
          })
      ),
    };
  } catch (e) {
    console.error('[workflow-refund] ledger read failed', e);
    return { kind: 'unknown', error: 'The Buzz ledger could not be asked whether it is refunded.' };
  }
}

/**
 * What one decision (an idempotency key) has paid per account, what was left before it paid anything,
 * and the parts its choice still owes. The split is planned as if it had paid nothing, so a retry
 * lands on the same parts, and only the accounts it has not paid yet are owed.
 */
function decisionParts(p: Plan, key: string, request: RefundRequest) {
  const paid: Record<string, number> = {};
  for (const c of p.credits)
    if (c.details.idempotencyKey === key)
      paid[c.accountType] = (paid[c.accountType] ?? 0) + c.amount;
  const asIfUnpaid = p.accounts.map((a) => ({
    ...a,
    refunded: Math.max(0, a.refunded - (paid[a.accountType] ?? 0)),
  }));
  const left = asIfUnpaid.reduce((t, a) => t + Math.max(0, a.charged - a.refunded), 0);
  const owed = Object.fromEntries(
    Object.entries(refundAmounts(asIfUnpaid, request)).filter(
      ([accountType]) => !(accountType in paid)
    )
  );
  return { paid, left, owed };
}

export type RefundResult =
  | { ok: true; refunded: Record<string, number>; alreadyRefunded: boolean }
  | {
      ok: false;
      status: number;
      error: string;
      refunded: Record<string, number>;
      /** Another refund of the request took the same credit first: reload, nothing was paid twice. */
      raced?: boolean;
      /** This decision started refunding with another choice: finish it with that one. */
      choiceChanged?: boolean;
    };

/** How much to give back: everything left, an overturn's released share, or a set amount. */
export type RefundRequest =
  | { kind: 'whole' }
  | { kind: 'share'; released: number; outputs: number }
  | { kind: 'custom'; amount: number };

/**
 * Refunds what the request asks for (never more than is left per account), and records what THIS call
 * gave back in the moderation history. `idempotencyKey` names one decision (a dispute, or one submit
 * of the request view's form): each account is paid at most once under it, so a retry after a lost or
 * unreadable answer, or a resume after one account failed, pays only what that decision still owes.
 */
export async function refundWorkflow(
  input: {
    moderatorId: number;
    ownerId: number;
    workflowId: string;
    reason: string;
    legs: ChargeLeg[];
    request?: RefundRequest;
    idempotencyKey: string;
    disputeId?: number;
    /** What asked for it, for the log: the request view's form, or a dispute's overturn. */
    via?: 'request' | 'dispute';
  },
  deps: RefundDeps = buzzDeps()
): Promise<RefundResult> {
  const result = await runRefund(input, deps);
  // Every refund, from every caller: the refund-volume alert reads this event.
  void logToAxiom({
    name: 'generation-workflow-refund',
    type: result.ok ? 'info' : 'warning',
    moderatorId: input.moderatorId,
    workflowId: input.workflowId,
    status: result.ok ? 200 : result.status,
    payload: {
      refunded: result.refunded,
      via: input.via ?? 'request',
      choice: input.request?.kind ?? 'whole',
    },
  });
  return result;
}

async function runRefund(
  input: Parameters<typeof refundWorkflow>[0],
  deps: RefundDeps
): Promise<RefundResult> {
  let p: Plan | null;
  try {
    p = await plan(input.workflowId, input.legs, deps);
  } catch (e) {
    console.error('[workflow-refund] ledger read failed', e);
    return { ok: false, status: 503, error: 'The Buzz ledger could not be asked.', refunded: {} };
  }
  if (!p) return { ok: false, status: 409, error: 'This request charged no Buzz.', refunded: {} };
  if (p.blocked) return { ok: false, status: 409, error: p.blocked, refunded: {} };
  const request = input.request ?? { kind: 'whole' };
  for (const c of p.credits)
    if (c.details.idempotencyKey === input.idempotencyKey) {
      // One decision, one choice: a retry asking for something else would pay a mix of the two.
      if (JSON.stringify(c.details.refundRequest) !== JSON.stringify(request))
        return {
          ok: false,
          status: 409,
          choiceChanged: true,
          error: `This refund already started as ${describeRequest(
            c.details.refundRequest as RefundRequest | undefined
          )}; finish it with the same choice, or reload the page to make a new one.`,
          refunded: {},
        };
    }
  const { paid: paidByKey, left, owed: amounts } = decisionParts(p, input.idempotencyKey, request);
  const amountError =
    input.request?.kind === 'custom' ? customRefundAmountError(input.request.amount, left) : null;
  if (amountError) return { ok: false, status: 400, error: amountError, refunded: {} };
  // A credit this decision made whose answer or read-back was lost was never recorded: record it now.
  if (Object.keys(paidByKey).length) {
    try {
      const recorded = await refundAccountsRecorded(
        input.ownerId,
        input.workflowId,
        input.idempotencyKey
      );
      const unrecorded = Object.fromEntries(
        Object.entries(paidByKey).filter(([accountType]) => !recorded.has(accountType))
      );
      if (Object.keys(unrecorded).length)
        await recordWorkflowRefund({
          ...input,
          refunded: unrecorded,
          choice: request.kind,
          idempotencyKey: input.idempotencyKey,
        });
    } catch (e) {
      console.error('[workflow-refund] refund history catch-up failed', e);
    }
  }
  if (!Object.keys(amounts).length)
    return {
      ok: true,
      refunded: {},
      // Nothing left to refund on the request, or this decision already paid all of its parts.
      alreadyRefunded: left === 0 || Object.keys(paidByKey).length > 0,
    };

  const refunded: Record<string, number> = {};
  const failures: string[] = [];
  let unknownToLedger = false;
  let raced = false;
  // A credit the service accepted whose row could not be read back: it may well have landed.
  let unconfirmed = false;
  const attemptId = crypto.randomUUID();
  const choice = input.request?.kind ?? 'whole';
  for (const [accountType, amount] of Object.entries(amounts)) {
    const n = p.credits.filter((c) => c.accountType === accountType).length + 1;
    const externalId = refundCreditExternalId(input.workflowId, accountType, n);
    let accepted = false;
    try {
      await deps.credit({
        externalTransactionId: externalId,
        toAccountId: input.ownerId,
        accountType,
        amount,
        description: 'Refund: generation (moderator)',
        // `workflowId` lets the user's transaction history net the refund against the charge.
        details: {
          workflowId: input.workflowId,
          moderatorRefund: true,
          moderatorId: input.moderatorId,
          reason: input.reason,
          refundAttemptId: attemptId,
          refundChoice: choice,
          refundRequest: request,
          idempotencyKey: input.idempotencyKey,
          ...(input.disputeId !== undefined ? { disputeId: input.disputeId } : {}),
        },
      });
      accepted = true;
    } catch (e) {
      // The outcome is decided by the ledger, read back below: a lost answer may still have landed.
      if (buzzApiStatusOf(e) === 404) unknownToLedger = true;
      console.error('[workflow-refund] refund credit failed', e);
    }
    const mine = await creditOutcome(deps, externalId, attemptId, input.idempotencyKey);
    if (mine === 'ours') refunded[accountType] = amount;
    else if (mine === 'earlier') continue;
    else {
      failures.push(accountType);
      if (mine === 'someone-else') raced = true;
      if (mine === 'missing' && accepted) unconfirmed = true;
    }
  }

  if (Object.keys(refunded).length)
    await recordWorkflowRefund({
      ...input,
      refunded,
      choice,
      idempotencyKey: input.idempotencyKey,
    });
  if (failures.length)
    return {
      ok: false,
      status: raced ? 409 : 502,
      raced,
      error: raced
        ? 'Another refund of this request landed at the same moment; reload to see what is left.'
        : unknownToLedger
        ? 'The Buzz ledger has no such transaction. Is BUZZ_ENDPOINT the right environment?'
        : unconfirmed
        ? `The Buzz service took the ${failures.join(
            ', '
          )} refund, but the ledger could not confirm it. Try again: it is not paid twice.`
        : `The Buzz service did not refund the ${failures.join(', ')} charge; try again.`,
      refunded,
    };
  return { ok: true, refunded, alreadyRefunded: false };
}

const describeRequest = (r: RefundRequest | undefined) =>
  !r
    ? 'another choice'
    : r.kind === 'custom'
    ? `a set amount of ${r.amount.toLocaleString('en-US')} Buzz`
    : r.kind === 'share'
    ? `the released share (${r.released} of ${r.outputs} outputs)`
    : 'all that was left';

/** Whether the credit now under `externalId` is this call's, this decision's earlier one, another
 *  refund's, or not there. */
async function creditOutcome(
  deps: RefundOnceDeps,
  externalId: string,
  attemptId: string,
  idempotencyKey: string
): Promise<'ours' | 'earlier' | 'someone-else' | 'missing'> {
  try {
    const row = (await deps.readByExternalId(externalId)) as {
      details?: { refundAttemptId?: unknown; idempotencyKey?: unknown } | null;
    } | null;
    if (!row) return 'missing';
    if (row.details?.refundAttemptId === attemptId) return 'ours';
    // This decision's own earlier credit, landed late: already paid, not a race.
    return row.details?.idempotencyKey === idempotencyKey ? 'earlier' : 'someone-else';
  } catch (e) {
    console.error('[workflow-refund] refund read-back failed', e);
    return 'missing';
  }
}
