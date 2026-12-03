import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { delegateGrantReads } from '@civitai/db-queries/block-delegate';
import {
  listAttempts,
  moveAttempt,
  touchAttempt,
  withConsentLock,
  type AttemptLedger,
  type AttemptRow,
} from '~/server/services/blocks/attempt-ledger.service';
import {
  decideDelegateMint,
  DELEGATE_TOKEN_SCOPE,
  type DelegateGrantRefusal,
} from '~/server/services/blocks/delegate-grant.service';

// The delegate attempt ledger (`block_delegate_attempts`): Postgres is the authority on what a
// delegate agent may spend under a user's offline cap. One row per submit. The Redis legs of the
// same submit (platform, consent budget) are reserved and refunded as for any page token; this row
// is the extra leg, settled to the workflow's actual charge by `reconcileDelegateAttempts`.

export type DelegateAttemptState =
  | 'reserved'
  | 'unknown'
  | 'submitted'
  | 'settled'
  | 'refunded'
  | 'failed';

export const DELEGATE_LEDGER: AttemptLedger<DelegateAttemptState> = {
  table: 'block_delegate_attempts',
  name: 'block-delegate',
  transitions: {
    reserved: ['submitted', 'refunded', 'unknown'],
    // Refunded when a retry under the same external id is submitted
    // (`releaseSupersededDelegateAttempts`); otherwise by hand, alarmed while it stays.
    unknown: ['submitted', 'refunded'],
    submitted: ['settled', 'failed', 'refunded'],
  },
  settledFrom: ['submitted', 'unknown'],
  extraSelect: sql``,
};

/**
 * How long after an ambiguous attempt was reserved its submit may still be in flight at the
 * orchestrator. The `(user, externalId)` dedupe is not verified atomic against an in-flight first
 * attempt (`submitWorkflowWithRetry`), so a same-key retry is trusted to be the same workflow only
 * once the first attempt is this old: before that, both keep counting (over, never under).
 */
export const DELEGATE_RETRY_SETTLED_MS = 10 * 60 * 1000;

export type DelegateReserveRefusal = DelegateGrantRefusal | 'app_mismatch';

export type DelegateReserveResult =
  | { ok: true; attemptId: string }
  | { ok: false; refusal: DelegateReserveRefusal };

/**
 * Reserve `amount` against the user's offline cap for this delegate client, or refuse. Under a row
 * lock on the user's consent for the client, so parallel reserves for the same pair sum: every
 * mint check runs again against what is committed now, then the attempt is inserted `reserved`.
 * A database error throws: the caller refuses the submit.
 */
export async function reserveDelegateAttempt(
  db: Kysely<DB>,
  input: {
    userId: number;
    clientId: string;
    appBlockId: string;
    amount: number;
    now: Date;
    /** The submit's orchestrator external id (`composeBlockExternalId`), from its idempotency key. */
    externalId?: string;
  }
): Promise<DelegateReserveResult> {
  const refuse = (refusal: DelegateReserveRefusal): DelegateReserveResult => ({
    ok: false,
    refusal,
  });
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) return refuse('cap');
  const reserved = await withConsentLock(db, input.userId, input.clientId, async (trx) => {
    // A retry of an ambiguous submit (same key, so the same orchestrator workflow) replaces the
    // `unknown` attempt it left: that reservation is the retry's, not new spend. Only an attempt
    // still inside the cap's period counts in `capUsed`, so only that one is credited.
    const externalId = input.externalId;
    const credit = externalId
      ? async (since: Date) => {
          const { rows } = await sql<{ held: string | number | null }>`
            SELECT COALESCE(SUM(reserved_amount), 0) AS held FROM block_delegate_attempts
            WHERE user_id = ${input.userId} AND delegate_client_id = ${input.clientId}
              AND external_id = ${externalId} AND state = 'unknown'
              AND created_at >= ${since}
              AND created_at < ${new Date(
                input.now.getTime() - DELEGATE_RETRY_SETTLED_MS
              )}`.execute(trx);
          return Number(rows[0]?.held ?? 0);
        }
      : undefined;
    const decision = await decideDelegateMint(
      {
        userId: input.userId,
        clientId: input.clientId,
        // The block token was minted for a delegate-scoped credential; that is what it re-checks.
        tokenScope: DELEGATE_TOKEN_SCOPE,
        now: input.now,
        credit,
      },
      delegateGrantReads(trx)
    );
    if (!decision.ok) return decision;
    if (decision.grant.appBlock.id !== input.appBlockId) return refuse('app_mismatch');
    if (input.amount > decision.grant.headroom) return refuse('cap');

    const attemptId = `dat_${randomUUID()}`;
    await sql`
      INSERT INTO block_delegate_attempts (
        attempt_id, user_id, delegate_client_id, app_block_id, state, reserved_amount, external_id
      ) VALUES (
        ${attemptId}, ${input.userId}, ${input.clientId}, ${input.appBlockId}, 'reserved',
        ${input.amount}, ${input.externalId ?? null}
      )`.execute(trx);
    return { ok: true as const, attemptId };
  });
  return reserved ?? refuse('consent');
}

/** `moveAttempt` on the delegate ledger. */
export async function transitionDelegateAttempt(
  db: Kysely<DB>,
  attemptId: string,
  from: DelegateAttemptState,
  to: DelegateAttemptState,
  patch: { workflowId?: string; externalId?: string; chargedAmount?: number } = {}
): Promise<boolean> {
  return moveAttempt(DELEGATE_LEDGER, db, attemptId, from, to, {
    workflowId: patch.workflowId,
    chargedAmount: patch.chargedAmount,
    externalId: patch.externalId,
  });
}

/**
 * After `attemptId` was submitted as `workflowId` under `externalId`, keep one counted attempt per
 * workflow. The orchestrator dedupes `(user, externalId)`, so a same-key retry reaches the same
 * workflow: every `unknown` attempt an ambiguous submit left under that id is refunded, and if an
 * older attempt already holds the workflow (a retry after a failure that came after the submit
 * landed), this one is refunded instead. Returns what it released.
 */
export async function releaseSupersededDelegateAttempts(
  db: Kysely<DB>,
  input: { attemptId: string; externalId: string; workflowId: string; now?: Date }
): Promise<{ unknown: number; duplicate: boolean }> {
  const settledBefore = new Date((input.now ?? new Date()).getTime() - DELEGATE_RETRY_SETTLED_MS);
  const { rows } = await sql<{ attemptId: string; state: DelegateAttemptState }>`
    SELECT a.attempt_id AS "attemptId", a.state
    FROM block_delegate_attempts a
    JOIN block_delegate_attempts self ON self.attempt_id = ${input.attemptId}
    WHERE a.user_id = self.user_id
      AND a.delegate_client_id = self.delegate_client_id
      AND a.attempt_id <> self.attempt_id
      AND (
        (a.state = 'unknown' AND a.external_id = ${input.externalId}
          AND a.created_at < ${settledBefore})
        OR (
          a.workflow_id = ${input.workflowId}
          AND a.state IN ('submitted', 'settled', 'failed')
          AND (a.created_at, a.attempt_id) < (self.created_at, self.attempt_id)
        )
      )`.execute(db);
  let unknown = 0;
  for (const row of rows.filter((r) => r.state === 'unknown')) {
    const moved = await transitionDelegateAttempt(db, row.attemptId, 'unknown', 'refunded', {
      workflowId: input.workflowId,
    });
    if (moved) unknown++;
  }
  // The older attempt is the workflow's record; it settles to the actual charge.
  const duplicate =
    rows.some((r) => r.state !== 'unknown') &&
    (await transitionDelegateAttempt(db, input.attemptId, 'submitted', 'refunded'));
  return { unknown, duplicate };
}

/**
 * The sweep's backstop for `releaseSupersededDelegateAttempts` failing after a submit: an `unknown`
 * attempt is refunded against a same-key retry only if that retry was reserved once the attempt was
 * old enough to trust. A retry inside the window may be a second workflow, so both keep counting.
 * Returns how many were released.
 */
export async function releaseRetriedDelegateAttempts(
  db: Kysely<DB>,
  now: Date,
  limit: number
): Promise<number> {
  const { rows } = await sql<{ attemptId: string; workflowId: string }>`
    SELECT DISTINCT ON (a.attempt_id) a.attempt_id AS "attemptId", r.workflow_id AS "workflowId"
    FROM block_delegate_attempts a
    JOIN block_delegate_attempts r
      ON r.user_id = a.user_id AND r.delegate_client_id = a.delegate_client_id
     AND r.external_id = a.external_id AND r.attempt_id <> a.attempt_id
     AND r.state IN ('submitted', 'settled', 'failed') AND r.workflow_id IS NOT NULL
     AND r.created_at >= a.created_at + ${`${DELEGATE_RETRY_SETTLED_MS} milliseconds`}::interval
    WHERE a.state = 'unknown' AND a.external_id IS NOT NULL
    ORDER BY a.attempt_id, r.created_at
    LIMIT ${limit}`.execute(db);
  let released = 0;
  for (const row of rows) {
    const moved = await transitionDelegateAttempt(db, row.attemptId, 'unknown', 'refunded', {
      workflowId: row.workflowId,
    });
    if (moved) released++;
  }
  return released;
}

/** Push an attempt still in `state` out of the next passes for `delaySeconds`. */
export async function touchDelegateAttempt(
  db: Kysely<DB>,
  attemptId: string,
  state: DelegateAttemptState,
  delaySeconds: number
): Promise<void> {
  await touchAttempt(DELEGATE_LEDGER, db, attemptId, state, delaySeconds);
}

export type DelegateAttemptRow = AttemptRow<DelegateAttemptState>;

/** Attempts in `state` last moved before `updatedBefore`, oldest first. */
export async function listDelegateAttempts(
  db: Kysely<DB>,
  input: { state: DelegateAttemptState; updatedBefore: Date; limit: number }
): Promise<DelegateAttemptRow[]> {
  return listAttempts(DELEGATE_LEDGER, db, input);
}
