import type { Workflow } from '@civitai/orchestration-client';
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { env } from '~/env/server';
import { logToAxiom, safeError } from '~/server/logging/client';
import {
  appBlockTag,
  orchestratorBlockStatus,
  TERMINAL_SNAPSHOT_STATUSES,
} from '~/server/services/blocks/workflow.service';
import { isWorkflowOwnedBy } from '~/server/services/orchestrator/assert-workflow-owner';

// The attempt ledgers behind offline spend: `runner_run_attempts` (recipe runners) and
// `block_delegate_attempts` (delegate agents). Postgres is the authority on what a client may spend
// under a user's offline cap. The two tables differ in their columns and in which states a submit
// passes through.

export type AttemptState =
  | 'reserved'
  | 'submitting'
  | 'unknown'
  | 'submitted'
  | 'settled'
  | 'refunded'
  | 'failed';

const FINAL_STATES: readonly AttemptState[] = ['settled', 'failed', 'refunded'];

/** Each ledger's table, named by a literal so the recipe-runner scan can read it. */
const TABLES = {
  runner_run_attempts: sql.table('runner_run_attempts'),
  block_delegate_attempts: sql.table('block_delegate_attempts'),
} as const;

export interface AttemptLedger<S extends AttemptState> {
  table: keyof typeof TABLES;
  /** Names the ledger in errors and in its alarm and log names (`<name>-reconcile-held`). */
  name: 'runner' | 'block-delegate';
  transitions: Readonly<Partial<Record<S, readonly S[]>>>;
  /** Leaving one of these for a final state stamps `settled_at`. */
  settledFrom: readonly S[];
  /** Columns beyond the shared ones that `listAttempts` returns (`, a.<col> AS "<key>"`). */
  extraSelect: RawBuilder<unknown>;
}

/** The columns both tables share, as `listAttempts` returns them. */
export interface AttemptRow<S extends AttemptState> {
  attemptId: string;
  userId: number;
  appBlockId: string;
  /** The app the block belongs to, for the workflow's app tag; null if the block is gone. */
  appId: string | null;
  state: S;
  reservedAmount: number;
  workflowId: string | null;
  updatedAt: Date;
}

/**
 * Run `fn` in a transaction holding a row lock on the user's consent for the client, so parallel
 * reserves for one (user, client) pair run one at a time and each counts what the others
 * committed. Null when there is no consent row: the caller refuses.
 */
export async function withConsentLock<T>(
  db: Kysely<DB>,
  userId: number,
  clientId: string,
  fn: (trx: Transaction<DB>) => Promise<T>
): Promise<T | null> {
  return db.transaction().execute(async (trx) => {
    const locked = await sql`
      SELECT 1 FROM "OauthConsent"
      WHERE "userId" = ${userId} AND "clientId" = ${clientId}
      FOR UPDATE`.execute(trx);
    if (locked.rows.length === 0) return null;
    return fn(trx);
  });
}

/**
 * Move an attempt from `from` to `to`, only if it is still in `from`. False: another writer moved
 * it first, and the caller must not act as if it had. Throws on a move the ledger does not allow.
 * A column whose value is null or absent keeps what it holds. `reservation` exists on the runner
 * table only, `externalId` is set by the delegate ledger only.
 */
export async function moveAttempt<S extends AttemptState>(
  ledger: AttemptLedger<S>,
  db: Kysely<DB>,
  attemptId: string,
  from: S,
  to: S,
  patch: {
    workflowId?: string;
    chargedAmount?: number;
    externalId?: string;
    reservation?: string;
  } = {}
): Promise<boolean> {
  if (!ledger.transitions[from]?.includes(to)) {
    throw new Error(`${ledger.name} attempt: no transition ${from} -> ${to}`);
  }
  const sets = [
    sql`workflow_id = COALESCE(${patch.workflowId ?? null}::text, workflow_id)`,
    sql`charged_amount = COALESCE(${patch.chargedAmount ?? null}::int, charged_amount)`,
  ];
  if (patch.externalId !== undefined) {
    sets.push(sql`external_id = COALESCE(${patch.externalId}::text, external_id)`);
  }
  if (patch.reservation !== undefined) {
    sets.push(sql`reservation = COALESCE(${patch.reservation}::jsonb, reservation)`);
  }
  const settles = ledger.settledFrom.includes(from) && FINAL_STATES.includes(to);
  const result = await sql`
    UPDATE ${TABLES[ledger.table]}
    SET state = ${to}, updated_at = now(), ${sql.join(sets)},
        settled_at = CASE WHEN ${settles} THEN now() ELSE settled_at END
    WHERE attempt_id = ${attemptId} AND state = ${from}`.execute(db);
  return Number(result.numAffectedRows ?? 0) > 0;
}

/**
 * Set `updated_at` of an attempt still in `state` to `delaySeconds` from now: `listAttempts` skips
 * it until then, and lists it last after.
 */
export async function touchAttempt<S extends AttemptState>(
  ledger: AttemptLedger<S>,
  db: Kysely<DB>,
  attemptId: string,
  state: S,
  delaySeconds: number
): Promise<void> {
  await sql`
    UPDATE ${TABLES[ledger.table]}
    SET updated_at = now() + ${delaySeconds}::int * interval '1 second'
    WHERE attempt_id = ${attemptId} AND state = ${state}`.execute(db);
}

/** Attempts in `state` last moved before `updatedBefore`, oldest first. */
export async function listAttempts<S extends AttemptState, Row extends AttemptRow<S>>(
  ledger: AttemptLedger<S>,
  db: Kysely<DB>,
  input: { state: S; updatedBefore: Date; limit: number; createdAfter?: Date }
): Promise<Row[]> {
  const { rows } = await sql<Row>`
    SELECT a.attempt_id AS "attemptId", a.user_id AS "userId", a.app_block_id AS "appBlockId",
           b.app_id AS "appId", a.state, a.reserved_amount AS "reservedAmount",
           a.workflow_id AS "workflowId", a.updated_at AS "updatedAt"${ledger.extraSelect}
    FROM ${TABLES[ledger.table]} a
    LEFT JOIN app_blocks b ON b.id = a.app_block_id
    WHERE a.state = ${input.state} AND a.updated_at < ${input.updatedBefore}
      ${input.createdAfter ? sql`AND a.created_at >= ${input.createdAfter}` : sql``}
    ORDER BY a.updated_at
    LIMIT ${input.limit}`.execute(db);
  return rows;
}

export function ledgerAlarm(name: string, payload: Record<string, unknown>, error?: unknown) {
  logToAxiom({
    name,
    type: 'error',
    payload,
    error: error === undefined ? undefined : safeError(error),
  });
}

const RECONCILE_BATCH = 200;
/** A held row is polled again after this; each poll wakes the workflow's recovery paths. */
const HELD_BACKOFF_SECONDS = 15 * 60;
/** A running row waits this long before its next GET, so rows past a full batch rotate in. */
const RUNNING_BACKOFF_SECONDS = 60;
/** An alarmed `unknown` row is pushed this far forward; with the hour threshold it re-alarms every 6h. */
const UNKNOWN_REALARM_SECONDS = 5 * 60 * 60;
export const UNKNOWN_ALARM_MS = 60 * 60 * 1000;

/** What each ledger does around the shared settle of a `submitted` attempt. */
export interface SettleHooks<S extends AttemptState, Row extends AttemptRow<S>> {
  getWorkflow(workflowId: string): Promise<Workflow | null>;
  /** Ids beyond the attempt id that this ledger's alarms and logs carry. */
  logIds?(row: Row): Record<string, unknown>;
  /** A workflow still running, at its cost so far. */
  onRunning?(row: Row, workflow: Workflow, actual: number): Promise<void>;
  /** A terminal workflow, before the ledger move. Must be idempotent. */
  beforeSettle?(row: Row & { workflowId: string }, status: string): Promise<void>;
  /** Only after this writer made the move out of `submitted`. */
  afterSettle?(row: Row, to: S, actual: number, workflow: Workflow): Promise<void>;
  /** What the workflow charged; defaults to `ceil(cost.total)`. */
  chargeOf?(workflow: Workflow): number;
}

/** `ceil(cost.total)`, or 0 when it is missing or not positive. */
export function workflowCostCharge(workflow: Workflow): number {
  const cost = workflow.cost?.total;
  return Math.ceil(typeof cost === 'number' && cost > 0 ? cost : 0);
}

type ReconcileOutcome = 'settled' | 'running' | 'held' | 'lost';

/**
 * Settle each `submitted` attempt whose workflow is terminal, to what the workflow charged. The
 * move out of `submitted` is the gate: only the writer that makes it runs `afterSettle`, so two
 * reconciler runs on one attempt settle it once.
 */
export async function reconcileSubmittedAttempts<S extends AttemptState, Row extends AttemptRow<S>>(
  ledger: AttemptLedger<S>,
  db: Kysely<DB>,
  hooks: SettleHooks<S, Row>,
  now = new Date(),
  limit = RECONCILE_BATCH
) {
  const rows = await listAttempts<S, Row>(ledger, db, {
    state: 'submitted' as S,
    updatedBefore: now,
    limit,
  });
  const counts: Record<ReconcileOutcome | 'errors', number> = {
    settled: 0,
    running: 0,
    held: 0,
    lost: 0,
    errors: 0,
  };
  for (const row of rows) {
    try {
      counts[await settleAttempt(ledger, db, hooks, row)]++;
    } catch (error) {
      counts.errors++;
      ledgerAlarm(`${ledger.name}-reconcile-error`, { attemptId: row.attemptId }, error);
    }
  }
  return counts;
}

async function settleAttempt<S extends AttemptState, Row extends AttemptRow<S>>(
  ledger: AttemptLedger<S>,
  db: Kysely<DB>,
  hooks: SettleHooks<S, Row>,
  row: Row
): Promise<ReconcileOutcome> {
  const submitted = 'submitted' as S;
  const held = async (reason: string) => {
    ledgerAlarm(`${ledger.name}-reconcile-held`, {
      attemptId: row.attemptId,
      workflowId: row.workflowId,
      reason,
    });
    // Out of the next passes, so held rows cannot fill every batch or poll the orchestrator hot.
    await touchAttempt(ledger, db, row.attemptId, submitted, HELD_BACKOFF_SECONDS);
    return 'held' as const;
  };
  if (!row.workflowId) return await held('no_workflow_id');
  const workflowId = row.workflowId;
  const workflow = await hooks.getWorkflow(workflowId);
  if (!workflow) return await held('workflow_not_found');
  // Every dev user shares the system token, so ids carry its owner (as `assertWorkflowOwner`).
  if (env.ORCHESTRATOR_MODE !== 'dev' && !isWorkflowOwnedBy(workflow.id, row.userId)) {
    return await held('owner_mismatch');
  }
  if (!row.appId || !(workflow.tags ?? []).includes(appBlockTag(row.appId))) {
    return await held('app_tag_mismatch');
  }

  const status = orchestratorBlockStatus(workflow);
  const actual = (hooks.chargeOf ?? workflowCostCharge)(workflow);
  if (!TERMINAL_SNAPSHOT_STATUSES.has(status)) {
    await hooks.onRunning?.(row, workflow, actual);
    await touchAttempt(ledger, db, row.attemptId, submitted, RUNNING_BACKOFF_SECONDS);
    return 'running';
  }

  const to = (status === 'succeeded' ? 'settled' : actual === 0 ? 'refunded' : 'failed') as S;
  // Idempotent, so before the gate: a crash after it would otherwise lose them for good.
  await hooks.beforeSettle?.({ ...row, workflowId }, status);
  const moved = await moveAttempt(ledger, db, row.attemptId, submitted, to, {
    chargedAmount: actual,
  });
  if (!moved) return 'lost';

  const ids = { attemptId: row.attemptId, ...hooks.logIds?.(row) };
  await hooks.afterSettle?.(row, to, actual, workflow);
  if (actual > row.reservedAmount) {
    ledgerAlarm(`${ledger.name}-charge-drift`, {
      ...ids,
      ceiling: row.reservedAmount,
      charged: actual,
    });
  }
  logToAxiom({
    name: `${ledger.name}-attempt-settled`,
    type: 'info',
    payload: { ...ids, state: to, charged: actual },
  });
  return 'settled';
}

/**
 * Alarm on every `unknown` attempt older than an hour (resolved by hand), then push each forward
 * so it alarms again every six hours while it stays `unknown`.
 */
export async function alarmStaleUnknownAttempts<S extends AttemptState>(
  ledger: AttemptLedger<S>,
  db: Kysely<DB>,
  now: Date,
  /** Rows reserved before this no longer count against any cap, so they stop alarming. */
  countedSince?: Date
): Promise<number> {
  const unknown = 'unknown' as S;
  const held = await listAttempts(ledger, db, {
    state: unknown,
    updatedBefore: new Date(now.getTime() - UNKNOWN_ALARM_MS),
    limit: RECONCILE_BATCH,
    createdAfter: countedSince,
  });
  if (held.length > 0) {
    ledgerAlarm(`${ledger.name}-attempt-unknown-stale`, {
      attemptIds: held.map((r) => r.attemptId),
    });
    for (const row of held) {
      await touchAttempt(ledger, db, row.attemptId, unknown, UNKNOWN_REALARM_SECONDS);
    }
  }
  return held.length;
}
