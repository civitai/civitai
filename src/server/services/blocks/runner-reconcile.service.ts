import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import type { CustomComfyStep, Workflow } from '@civitai/orchestration-client';
import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { RUNNER_TOKEN_LIFETIME_SECONDS } from '~/server/services/block-token.service';
import {
  alarmStaleUnknownAttempts,
  ledgerAlarm as alarm,
  reconcileSubmittedAttempts,
  UNKNOWN_ALARM_MS,
} from '~/server/services/blocks/attempt-ledger.service';
import { settleReservedLegs } from '~/server/services/blocks/custom-comfy-settle.service';
import {
  listRunnerAttempts,
  RUNNER_LEDGER,
  transitionRunnerAttempt,
  type RunnerAttemptRow,
  type RunnerAttemptState,
} from '~/server/services/blocks/runner-ledger.service';
import { cancelWorkflow } from '~/server/services/orchestrator/workflows';

// The recipe runner's ledger jobs. Runner tokens cannot poll, and a runner submit writes no settle
// record, so these are the only paths that settle or release a runner attempt.

/** A submit that has not reached the orchestrator within this long never will. */
const SUBMIT_DEADLINE_SECONDS = 10 * 60;
export const RUNNER_ATTEMPT_STALE_MS =
  (RUNNER_TOKEN_LIFETIME_SECONDS + SUBMIT_DEADLINE_SECONDS) * 1000;
export const RUNNER_UNKNOWN_ALARM_MS = UNKNOWN_ALARM_MS;
const BATCH = 200;
const CANCEL_MARKER_TTL_SECONDS = 60 * 60;

export interface RunnerReconcileDeps {
  /** The workflow, or null when the orchestrator has none by that id. */
  getWorkflow(workflowId: string): Promise<Workflow | null>;
  /** The HTTP status of the cancel; throws (with `status`) on a non-2xx. */
  cancelWorkflow(workflowId: string): Promise<number | undefined>;
  /** The `block_workflows` read model. */
  markWorkflowStatus(workflowId: string, status: string): Promise<unknown>;
  reverseAuthorFee(workflowId: string, terminalStatus: string): Promise<unknown>;
  /** Mirrors a final attempt to the recipe-run it serves, if any. Never throws. */
  mirrorFinal?(attemptId: string, state: RunnerAttemptState, workflow: Workflow): Promise<void>;
}

const liveDeps: RunnerReconcileDeps = {
  getWorkflow: async (workflowId) => {
    const { readWorkflowOrNull } = await import(
      '~/server/services/blocks/recipe-runner-loop.service'
    );
    return readWorkflowOrNull(workflowId);
  },
  cancelWorkflow: async (workflowId) =>
    cancelWorkflow({ workflowId, client: internalOrchestratorClient, throwOnError: true }),
  markWorkflowStatus: async (workflowId, status) => {
    const { updateBlockWorkflowStatus } = await import(
      '~/server/services/blocks/block-workflows.service'
    );
    return updateBlockWorkflowStatus({ workflowId, status: status as never });
  },
  reverseAuthorFee: async (workflowId, terminalStatus) => {
    const { reverseBlockAuthorFee } = await import(
      '~/server/services/blocks/author-fee-charge.service'
    );
    return reverseBlockAuthorFee({ workflowId, terminalStatus });
  },
  mirrorFinal: async (attemptId, state, workflow) => {
    const { mirrorFinalAttempt } = await import(
      '~/server/services/blocks/recipe-runner-loop.service'
    );
    return mirrorFinalAttempt(attemptId, state, workflow);
  },
};

/**
 * Settle each `submitted` attempt whose workflow is terminal, from the attempt row
 * (`reconcileSubmittedAttempts`). Only the writer that moves the row out of `submitted` moves the
 * Redis legs, so two reconciler runs on one attempt settle it once.
 */
export async function reconcileRunnerAttempts(
  db: Kysely<DB>,
  deps: RunnerReconcileDeps = liveDeps,
  now = new Date(),
  limit?: number
) {
  return reconcileSubmittedAttempts<RunnerAttemptState, RunnerAttemptRow>(
    RUNNER_LEDGER,
    db,
    {
      getWorkflow: deps.getWorkflow,
      logIds: (row) => ({ runId: row.runId }),
      onRunning: async (row, workflow, actual) => {
        const observed = Math.max(actual, liveCustomComfyCost(workflow));
        if (observed > row.reservedAmount) await cancelOverCeiling(deps, row, observed);
      },
      beforeSettle: async (row, status) => {
        await deps
          .markWorkflowStatus(row.workflowId, status)
          .catch((error) =>
            alarm('runner-reconcile-read-model', { attemptId: row.attemptId }, error)
          );
        if (status !== 'succeeded') await deps.reverseAuthorFee(row.workflowId, status);
      },
      afterSettle: async (row, to, actual, workflow) => {
        if (row.reservation) {
          // Overage is charged too: the ledger and every cap counter adopt the actual charge.
          await settleReservedLegs(row.reservation, row.reservation.amount, actual, true);
        } else {
          alarm('runner-reconcile-no-reservation', { attemptId: row.attemptId });
        }
        // A failed mirror must not fail the batch (the loop retries it). An attempt with no
        // recipe-run has nothing to mirror, so it costs no read.
        if (row.pdRunUrn)
          await deps
            .mirrorFinal?.(row.attemptId, to, workflow)
            .catch((error) =>
              alarm('runner-reconcile-mirror', { attemptId: row.attemptId }, error)
            );
      },
    },
    now,
    limit
  );
}

/**
 * The backstop for a per-run bound the orchestrator does not enforce: cancel a workflow whose cost
 * passed the attempt's reserved ceiling. Cancels only; the settle adopts whatever it charged. Once
 * per attempt (a marker), released when the cancel fails so the next run retries it.
 */
async function cancelOverCeiling(
  deps: RunnerReconcileDeps,
  row: RunnerAttemptRow,
  observedCost: number
) {
  const key = `${REDIS_KEYS.BLOCKS.RUNNER_OVER_CEILING_CANCEL}:${row.attemptId}` as const;
  if ((await redis.set(key, '1', { NX: true, EX: CANCEL_MARKER_TTL_SECONDS })) === null) return;
  const payload = {
    attemptId: row.attemptId,
    runId: row.runId,
    workflowId: row.workflowId,
    ceiling: row.reservedAmount,
    observedCost,
    reason: 'over_reserved_ceiling',
  };
  try {
    const status = await deps.cancelWorkflow(row.workflowId!);
    alarm('runner-attempt-over-ceiling', { ...payload, outcome: 'canceled', status });
  } catch (error) {
    await redis.del(key);
    const status = (error as { status?: number }).status ?? null;
    alarm('runner-attempt-over-ceiling', { ...payload, outcome: 'cancel_failed', status }, error);
  }
}

/**
 * What a running customComfy workflow has accrued. `cost.total` prices finished attempts only, so
 * mid-run it reads 0; each step's `usage.estimatedCost` covers the current attempt too, as fresh as
 * the worker's last runtime report. Runner tips are 0.
 */
function liveCustomComfyCost(workflow: Workflow): number {
  let total = 0;
  for (const step of workflow.steps ?? []) {
    if (step.$type !== 'customComfy') continue;
    const estimated = (step as CustomComfyStep).output?.usage?.estimatedCost;
    if (typeof estimated === 'number' && estimated > 0) total += Math.ceil(estimated);
  }
  return total;
}

/**
 * Release attempts a submit stalled on. `reserved` (never sent) -> `refunded`. `submitting` (may
 * have been sent) -> `unknown`, never refunded. Alarms on every `unknown` older than an hour,
 * which is resolved by hand, then again every six hours while it stays `unknown`.
 */
export async function sweepRunnerAttempts(db: Kysely<DB>, now = new Date()) {
  const stale = new Date(now.getTime() - RUNNER_ATTEMPT_STALE_MS);
  let refunded = 0;
  let unknown = 0;
  // A `reserved` attempt names no Redis legs (the `submitting` move writes them). A leg its
  // crashed submit already took stays counted until its key expires: the stricter cap.
  for (const row of await listRunnerAttempts(db, {
    state: 'reserved',
    updatedBefore: stale,
    limit: BATCH,
  })) {
    if (await transitionRunnerAttempt(db, row.attemptId, 'reserved', 'refunded')) refunded++;
  }
  for (const row of await listRunnerAttempts(db, {
    state: 'submitting',
    updatedBefore: stale,
    limit: BATCH,
  })) {
    if (await transitionRunnerAttempt(db, row.attemptId, 'submitting', 'unknown')) {
      unknown++;
      alarm('runner-attempt-unknown', { attemptId: row.attemptId, reason: 'stalled_submit' });
    }
  }
  const unknownStale = await alarmStaleUnknownAttempts(RUNNER_LEDGER, db, now);
  return { refunded, unknown, unknownStale };
}
