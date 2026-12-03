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
  input: { userId: number; clientId: string; appBlockId: string; amount: number; now: Date }
): Promise<DelegateReserveResult> {
  const refuse = (refusal: DelegateReserveRefusal): DelegateReserveResult => ({
    ok: false,
    refusal,
  });
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) return refuse('cap');
  const reserved = await withConsentLock(db, input.userId, input.clientId, async (trx) => {
    const decision = await decideDelegateMint(
      {
        userId: input.userId,
        clientId: input.clientId,
        // The block token was minted for a delegate-scoped credential; that is what it re-checks.
        tokenScope: DELEGATE_TOKEN_SCOPE,
        now: input.now,
      },
      delegateGrantReads(trx)
    );
    if (!decision.ok) return decision;
    if (decision.grant.appBlock.id !== input.appBlockId) return refuse('app_mismatch');
    if (input.amount > decision.grant.headroom) return refuse('cap');

    const attemptId = `dat_${randomUUID()}`;
    await sql`
      INSERT INTO block_delegate_attempts (
        attempt_id, user_id, delegate_client_id, app_block_id, state, reserved_amount
      ) VALUES (
        ${attemptId}, ${input.userId}, ${input.clientId}, ${input.appBlockId}, 'reserved',
        ${input.amount}
      )`.execute(trx);
    return { ok: true as const, attemptId };
  });
  return reserved ?? refuse('consent');
}

/**
 * Move an attempt from `from` to `to`, only if it is still in `from`. False: another writer moved
 * it first, and the caller must not act as if it had. Leaving `submitted` or `unknown` stamps
 * `settled_at`.
 */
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
 * After `attemptId` was submitted as `workflowId` under `externalId`: refund every `unknown`
 * attempt of the same user and client under that external id. An ambiguous submit left those, and
 * the orchestrator dedupes `(user, externalId)`, so the retry reached the same workflow: it is now
 * counted once, by `attemptId`, and settled to its actual charge. Returns how many were released.
 */
export async function releaseSupersededDelegateAttempts(
  db: Kysely<DB>,
  input: { attemptId: string; externalId: string; workflowId: string }
): Promise<number> {
  const { rows } = await sql<{ attemptId: string }>`
    SELECT a.attempt_id AS "attemptId"
    FROM block_delegate_attempts a
    JOIN block_delegate_attempts self ON self.attempt_id = ${input.attemptId}
    WHERE a.state = 'unknown'
      AND a.external_id = ${input.externalId}
      AND a.user_id = self.user_id
      AND a.delegate_client_id = self.delegate_client_id
      AND a.attempt_id <> self.attempt_id`.execute(db);
  let released = 0;
  for (const row of rows) {
    if (
      await transitionDelegateAttempt(db, row.attemptId, 'unknown', 'refunded', {
        workflowId: input.workflowId,
      })
    ) {
      released++;
    }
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
