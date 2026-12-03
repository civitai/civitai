import type { Workflow } from '@civitai/orchestration-client';
import { SIMPLE_BUZZ_LIMIT_PERIOD_DAYS } from '@civitai/auth/buzz-limit';
import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  alarmStaleUnknownAttempts,
  ledgerAlarm,
  reconcileSubmittedAttempts,
  UNKNOWN_ALARM_MS,
  workflowCostCharge,
} from '~/server/services/blocks/attempt-ledger.service';
import {
  DELEGATE_LEDGER,
  listDelegateAttempts,
  transitionDelegateAttempt,
  type DelegateAttemptRow,
  type DelegateAttemptState,
} from '~/server/services/blocks/delegate-ledger.service';

// Settles delegate attempts to what their workflow actually charged. Only the ledger row moves:
// a delegate submit runs through the ordinary page arms, whose own settle hooks move the Redis legs,
// the author fee and the `block_workflows` read model, so no settle hook is passed here.

const BATCH = 200;
/** Past the longest cap period an `unknown` row counts against no cap, so it stops alarming. */
const LONGEST_CAP_PERIOD_MS =
  Math.max(...Object.values(SIMPLE_BUZZ_LIMIT_PERIOD_DAYS)) * 24 * 60 * 60 * 1000;

/**
 * The larger of the workflow's cost and its net Buzz movement (debits minus credits), so a canceled
 * or partly run workflow never settles below what moved. Over-counting the cap fails safe.
 */
export function delegateWorkflowCharge(workflow: Workflow): number {
  const net = (workflow.transactions?.list ?? []).reduce(
    (sum, t) => sum + (t.type === 'debit' ? t.amount : t.type === 'credit' ? -t.amount : 0),
    0
  );
  return Math.max(workflowCostCharge(workflow), Math.ceil(net > 0 ? net : 0));
}
/** A `reserved` row this old lost its submit's move (a crash, a ledger error): it is `unknown`. */
export const DELEGATE_RESERVED_STALE_MS = 30 * 60 * 1000;
/** An `unknown` row is alarmed from this age, then again every six hours while it stays. */
export const DELEGATE_UNKNOWN_ALARM_MS = UNKNOWN_ALARM_MS;

export interface DelegateReconcileDeps {
  /** The workflow, or null when the orchestrator has none by that id. */
  getWorkflow(workflowId: string): Promise<Workflow | null>;
}

const liveDeps: DelegateReconcileDeps = {
  getWorkflow: async (workflowId) => {
    const { readWorkflowOrNull } = await import(
      '~/server/services/blocks/recipe-runner-loop.service'
    );
    return readWorkflowOrNull(workflowId);
  },
};

/** Settle `submitted` attempts whose workflow has ended. */
export async function reconcileDelegateAttempts(
  db: Kysely<DB>,
  deps: DelegateReconcileDeps = liveDeps,
  now = new Date(),
  limit?: number
) {
  return reconcileSubmittedAttempts<DelegateAttemptState, DelegateAttemptRow>(
    DELEGATE_LEDGER,
    db,
    { getWorkflow: deps.getWorkflow, chargeOf: delegateWorkflowCharge },
    now,
    limit
  );
}

/**
 * Stale `reserved` attempts (the submit never moved them) -> `unknown`, never refunded: the
 * submit may have reached the orchestrator. Alarms on every `unknown` older than an hour, which is
 * resolved by hand, then again every six hours while it stays `unknown`. Both keep counting
 * against the user's cap meanwhile.
 */
export async function sweepDelegateAttempts(db: Kysely<DB>, now = new Date()) {
  const stale = await listDelegateAttempts(db, {
    state: 'reserved',
    updatedBefore: new Date(now.getTime() - DELEGATE_RESERVED_STALE_MS),
    limit: BATCH,
  });
  let unknown = 0;
  for (const row of stale) {
    if (await transitionDelegateAttempt(db, row.attemptId, 'reserved', 'unknown')) {
      unknown++;
      ledgerAlarm('block-delegate-attempt-unknown', {
        attemptId: row.attemptId,
        reason: 'stalled',
      });
    }
  }
  const unknownStale = await alarmStaleUnknownAttempts(
    DELEGATE_LEDGER,
    db,
    now,
    new Date(now.getTime() - LONGEST_CAP_PERIOD_MS)
  );
  return { unknown, unknownStale };
}
