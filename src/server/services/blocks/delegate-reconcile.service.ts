import type { Workflow } from '@civitai/orchestration-client';
import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  alarmStaleUnknownAttempts,
  ledgerAlarm,
  reconcileSubmittedAttempts,
  UNKNOWN_ALARM_MS,
} from '~/server/services/blocks/attempt-ledger.service';
import {
  DELEGATE_LEDGER,
  listDelegateAttempts,
  releaseRetriedDelegateAttempts,
  transitionDelegateAttempt,
  type DelegateAttemptRow,
  type DelegateAttemptState,
} from '~/server/services/blocks/delegate-ledger.service';

// Settles delegate attempts to what their workflow actually charged. Only the ledger row moves:
// a delegate submit runs through the ordinary page arms, whose own settle hooks move the Redis legs,
// the author fee and the `block_workflows` read model, so no settle hook is passed here.

const BATCH = 200;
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
    { getWorkflow: deps.getWorkflow },
    now,
    limit
  );
}

/**
 * Stale `reserved` attempts (the submit never moved them) -> `unknown`, never refunded: the
 * submit may have reached the orchestrator. An `unknown` attempt whose same-key retry was
 * submitted is refunded once it is old enough to trust the dedupe. Alarms on every `unknown` older than an hour, which is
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
  const retried = await releaseRetriedDelegateAttempts(db, now, BATCH);
  const unknownStale = await alarmStaleUnknownAttempts(DELEGATE_LEDGER, db, now);
  return { unknown, retried, unknownStale };
}
