import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { runnerMintReads } from '@civitai/db-queries/recipe-runner';
import {
  listAttempts,
  moveAttempt,
  touchAttempt,
  withConsentLock,
  type AttemptLedger,
} from '~/server/services/blocks/attempt-ledger.service';
import {
  decideRunnerMint,
  RUNNER_TOKEN_SCOPE,
  type RunnerMintRefusal,
} from '~/server/services/blocks/runner-mint.service';

// The recipe runner's attempt ledger (`runner_run_attempts`): Postgres is the authority on what a
// runner may spend. One row per submit attempt of a run; a partial unique index allows one live
// attempt per run.

export type RunnerAttemptState =
  | 'reserved'
  | 'submitting'
  | 'unknown'
  | 'submitted'
  | 'settled'
  | 'refunded'
  | 'failed';

export const RUNNER_LEDGER: AttemptLedger<RunnerAttemptState> = {
  table: 'runner_run_attempts',
  name: 'runner',
  transitions: {
    reserved: ['submitting', 'refunded'],
    submitting: ['submitted', 'refunded', 'unknown'],
    // Adopted: the sweeper moved a sent attempt to `unknown` before its submit returned a workflow.
    unknown: ['submitted'],
    // The reconciler, on a terminal workflow.
    submitted: ['settled', 'failed', 'refunded'],
  },
  settledFrom: ['submitted'],
  extraSelect: sql`, a.run_id AS "runId", a.reservation, a.pd_run_urn AS "pdRunUrn"`,
};

/**
 * The Redis legs an attempt holds, each reserved for `amount`: key names and amounts only. Written
 * by the `reserved -> submitting` move, so a `reserved` attempt has none.
 */
export interface RunnerReservation {
  buzzCapKey: string;
  consentBudgetKey: string | null;
  appSpendKey: string | null;
  amount: number;
}

export type RunnerReserveRefusal = RunnerMintRefusal | 'run_mismatch';

export type RunnerReserveResult =
  | { ok: true; attemptId: string; attemptNo: number }
  | { ok: false; refusal: RunnerReserveRefusal };

function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === '23505';
}

/**
 * Reserve one attempt of a run, or refuse. Under a row lock on the user's consent for the runner
 * client, so the cap and runs-per-period counts cannot race another reserve for the same pair:
 * every mint check runs again against what is committed now, then the attempt is inserted in
 * `reserved`. A second live attempt for the run, however it raced, refuses as `run_live`.
 * A database error throws: the caller refuses the submit.
 */
export async function reserveRunnerAttempt(
  db: Kysely<DB>,
  input: {
    userId: number;
    clientId: string;
    authorizationId: string;
    runKey: string;
    runId: string;
    appBlockId: string;
    amount: number;
    externalId: string;
    now: Date;
  }
): Promise<RunnerReserveResult> {
  const refuse = (refusal: RunnerReserveRefusal): RunnerReserveResult => ({ ok: false, refusal });
  try {
    const reserved = await withConsentLock(db, input.userId, input.clientId, async (trx) => {
      const decision = await decideRunnerMint(
        {
          userId: input.userId,
          clientId: input.clientId,
          // The block token was minted for a runner-scoped credential; that is what it re-checks.
          tokenScope: RUNNER_TOKEN_SCOPE,
          request: {
            authorizationId: input.authorizationId,
            runKey: input.runKey,
            amount: input.amount,
          },
          now: input.now,
        },
        runnerMintReads(trx)
      );
      if (!decision.ok) return decision;
      if (decision.grant.runId !== input.runId || decision.grant.appBlock.id !== input.appBlockId) {
        return refuse('run_mismatch');
      }

      const attemptId = `rat_${randomUUID()}`;
      const { rows } = await sql<{ attemptNo: number }>`
        INSERT INTO runner_run_attempts (
          attempt_id, run_id, attempt_no, user_id, runner_client_id, app_block_id,
          authorization_id, state, reserved_amount, external_id
        )
        SELECT ${attemptId}, ${input.runId}, COALESCE(MAX(attempt_no), 0) + 1, ${input.userId},
               ${input.clientId}, ${input.appBlockId}, ${input.authorizationId}, 'reserved',
               ${input.amount}, ${input.externalId}
        FROM runner_run_attempts WHERE run_id = ${input.runId}
        RETURNING attempt_no AS "attemptNo"`.execute(trx);
      return { ok: true as const, attemptId, attemptNo: Number(rows[0].attemptNo) };
    });
    return reserved ?? refuse('consent');
  } catch (e) {
    if (isUniqueViolation(e)) return refuse('run_live');
    throw e;
  }
}

/**
 * Move an attempt from `from` to `to`, only if it is still in `from`. False: another writer moved
 * it first, and the caller must not act as if it had. Leaving `submitted` stamps `settled_at`.
 */
export async function transitionRunnerAttempt(
  db: Kysely<DB>,
  attemptId: string,
  from: RunnerAttemptState,
  to: RunnerAttemptState,
  patch: { workflowId?: string; reservation?: RunnerReservation; chargedAmount?: number } = {}
): Promise<boolean> {
  return moveAttempt(RUNNER_LEDGER, db, attemptId, from, to, {
    workflowId: patch.workflowId,
    chargedAmount: patch.chargedAmount,
    reservation: patch.reservation ? JSON.stringify(patch.reservation) : undefined,
  });
}

/**
 * Set `updated_at` of an attempt still in `state` to `delaySeconds` from now: `listRunnerAttempts`
 * skips it until then, and lists it last after.
 */
export async function touchRunnerAttempt(
  db: Kysely<DB>,
  attemptId: string,
  state: RunnerAttemptState,
  delaySeconds: number
): Promise<void> {
  await touchAttempt(RUNNER_LEDGER, db, attemptId, state, delaySeconds);
}

/** An attempt's state, or null when there is no such attempt. */
export async function readRunnerAttemptState(
  db: Kysely<DB>,
  attemptId: string
): Promise<RunnerAttemptState | null> {
  const { rows } = await sql<{ state: RunnerAttemptState }>`
    SELECT state FROM runner_run_attempts WHERE attempt_id = ${attemptId}`.execute(db);
  return rows[0]?.state ?? null;
}

export interface RunnerAttemptRow {
  attemptId: string;
  runId: string;
  userId: number;
  appBlockId: string;
  /** The app the block belongs to, for the workflow's app tag; null if the block is gone. */
  appId: string | null;
  state: RunnerAttemptState;
  reservedAmount: number;
  workflowId: string | null;
  reservation: RunnerReservation | null;
  updatedAt: Date;
  /** The recipe-run the attempt mirrors; null for an attempt that serves none. */
  pdRunUrn: string | null;
}

/** Attempts in `state` last moved before `updatedBefore`, oldest first. */
export async function listRunnerAttempts(
  db: Kysely<DB>,
  input: { state: RunnerAttemptState; updatedBefore: Date; limit: number }
): Promise<RunnerAttemptRow[]> {
  return listAttempts<RunnerAttemptState, RunnerAttemptRow>(RUNNER_LEDGER, db, input);
}
