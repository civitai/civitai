import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';

// The recipe runner's tables (`runner_*`) and the offline cap columns on "OauthConsent" are
// `@no-type` (raw SQL only), applied by hand in migration `20271204120000_recipe_runner_ledger`.

export interface RunnerClientRow {
  userId: number;
  isConfidential: boolean;
  skipConsent: boolean;
  grants: string[];
  accessMode: string;
}
/**
 * A client that may hold runner tokens at all: Civitai-owned (`systemUserId`), confidential,
 * consented, open (a disabled or testers-only client mints nothing), and no device flow.
 * `grants` stores the URN; the bare name is refused too, so a hand-written row cannot slip past.
 * The one copy of this rule: the auth hub's issuance and the main app's mint both call it.
 */
export function isRunnerClient(
  client: RunnerClientRow | null | undefined,
  systemUserId: number
): boolean {
  return (
    client != null &&
    client.userId === systemUserId &&
    client.isConfidential === true &&
    client.skipConsent === false &&
    client.accessMode === 'open' &&
    !client.grants.includes('urn:ietf:params:oauth:grant-type:device_code') &&
    !client.grants.includes('device_code')
  );
}

export interface RunnerBindingRow {
  appBlockId: string;
  status: string;
}
export interface RunnerAppBlockRow {
  id: string;
  appId: string;
  blockId: string;
  status: string;
}
export interface RunnerConsentRow {
  /** The zoneless column read as UTC. */
  offlineGrantedAt: Date | null;
  offlineBuzzLimit: number | null;
  offlineBuzzPeriod: string | null;
}
export interface RunnerAuthorizationRow {
  id: string;
  userId: number;
  runnerClientId: string;
  kind: string;
  runId: string | null;
  /** The binding hashes a runner submit must reproduce (binding v1). */
  recipeVersionHash: string;
  paramsHash: string;
  maxAmountPerRun: number;
  maxRunsPerPeriod: number | null;
  period: string | null;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}

/** The columns `isRunnerClient` decides on. Pass a primary client. */
export async function readRunnerClient(
  db: Kysely<DB>,
  clientId: string
): Promise<RunnerClientRow | null> {
  const row = await db
    .selectFrom('OauthClient')
    .select(['userId', 'isConfidential', 'skipConsent', 'grants', 'accessMode'])
    .where('id', '=', clientId)
    .executeTakeFirst();
  return row ?? null;
}

/** Reads the runner mint needs; see `decideRunnerMint` in the main app. */
export interface RunnerMintReads {
  client(clientId: string): Promise<RunnerClientRow | null>;
  binding(clientId: string): Promise<RunnerBindingRow | null>;
  appBlock(appBlockId: string): Promise<RunnerAppBlockRow | null>;
  consent(userId: number, clientId: string): Promise<RunnerConsentRow | null>;
  authorization(id: string): Promise<RunnerAuthorizationRow | null>;
  hasLiveAttempt(runId: string): Promise<boolean>;
  /**
   * Whether an attempt of the run reached a workflow that ended without success: charged, or
   * refunded after running. The run is over, since a retry reuses its externalId and so the workflow.
   */
  hasSpentAttempt(runId: string): Promise<boolean>;
  /** Spend counted against the offline cap since `since`, for (user, client). */
  capUsed(userId: number, clientId: string, since: Date): Promise<number>;
  /** Runs of `authorizationId` that hold or held a live or spent attempt since `since`. */
  runsSince(authorizationId: string, since: Date): Promise<number>;
}

async function readOne<T>(db: Kysely<DB>, query: RawBuilder<T>): Promise<T | null> {
  const { rows } = await query.execute(db);
  return (rows[0] as T | undefined) ?? null;
}

/** Pass a primary client. */
export function readAppBlock(db: Kysely<DB>, appBlockId: string) {
  return readOne<RunnerAppBlockRow>(
    db,
    sql`SELECT id, app_id AS "appId", block_id AS "blockId", status
        FROM app_blocks WHERE id = ${appBlockId}`
  );
}

/** The offline grant and Buzz cap a user gave a client. Pass a primary client. */
export function readOfflineConsent(db: Kysely<DB>, userId: number, clientId: string) {
  return readOne<RunnerConsentRow>(
    db,
    sql`SELECT ("offlineGrantedAt" AT TIME ZONE 'UTC') AS "offlineGrantedAt",
               "offlineBuzzLimit", "offlineBuzzPeriod"
        FROM "OauthConsent" WHERE "userId" = ${userId} AND "clientId" = ${clientId}`
  );
}

/** An attempts table metered against an OauthConsent offline cap. */
export interface OfflineCapLedger {
  /** The attempts table, as a literal `sql` fragment. */
  table: RawBuilder<unknown>;
  /** Its client id column, as a literal `sql` fragment. */
  clientColumn: RawBuilder<unknown>;
  /** States that hold or spent budget at `COALESCE(charged, reserved)`; `failed` counts at its charge. */
  capStates: readonly string[];
}

/**
 * Spend counted against the offline cap since `since`, for (user, client). The one copy of how
 * spend is counted: both ledgers meter one OauthConsent cap.
 */
export async function readOfflineCapUsed(
  db: Kysely<DB>,
  ledger: OfflineCapLedger,
  userId: number,
  clientId: string,
  since: Date
): Promise<number> {
  const row = await readOne<{ used: string | number | null }>(
    db,
    sql`SELECT COALESCE(SUM(
          CASE WHEN state = 'failed' THEN COALESCE(charged_amount, 0)
               ELSE COALESCE(charged_amount, reserved_amount) END
        ), 0) AS used
        FROM ${ledger.table}
        WHERE user_id = ${userId} AND ${ledger.clientColumn} = ${clientId}
          AND created_at > ${since}
          AND (state = ANY(${[...ledger.capStates]}) OR state = 'failed')`
  );
  // A missing row is not "nothing spent": refuse by counting the cap as used.
  return row ? Number(row.used) : Number.POSITIVE_INFINITY;
}

/** Attempt states that hold or spent budget; also a run's live states. `failed` is counted separately in `capUsed`. */
export const RUNNER_CAP_STATES = ['reserved', 'submitting', 'unknown', 'submitted', 'settled'];
export const RUNNER_CAP_LEDGER: OfflineCapLedger = {
  table: sql`runner_run_attempts`,
  clientColumn: sql`runner_client_id`,
  capStates: RUNNER_CAP_STATES,
};

/** An attempt whose workflow ended without success: a failure that was charged, or a refund of one that ran. */
const spentAttempt = sql`((state = 'failed' AND charged_amount > 0)
  OR (state = 'refunded' AND workflow_id IS NOT NULL))`;

/**
 * The runner mint reads. Pass a primary client: a consent change, revocation or attempt written
 * moments ago must be seen.
 */
export function runnerMintReads(db: Kysely<DB>): RunnerMintReads {
  const one = async <T>(query: RawBuilder<T>): Promise<T | null> => {
    const { rows } = await query.execute(db);
    return (rows[0] as T | undefined) ?? null;
  };
  return {
    client: (clientId) => readRunnerClient(db, clientId),
    binding: (clientId) =>
      one<RunnerBindingRow>(sql`
        SELECT app_block_id AS "appBlockId", status
        FROM runner_client_bindings WHERE runner_client_id = ${clientId}`),
    appBlock: (appBlockId) => readAppBlock(db, appBlockId),
    consent: (userId, clientId) => readOfflineConsent(db, userId, clientId),
    authorization: (id) =>
      one<RunnerAuthorizationRow>(sql`
        SELECT id, user_id AS "userId", runner_client_id AS "runnerClientId", kind,
               run_id AS "runId", recipe_version_hash AS "recipeVersionHash",
               params_hash AS "paramsHash", max_amount_per_run AS "maxAmountPerRun",
               max_runs_per_period AS "maxRunsPerPeriod", period,
               created_at AS "createdAt", expires_at AS "expiresAt", revoked_at AS "revokedAt"
        FROM runner_run_authorizations WHERE id = ${id}`),
    hasLiveAttempt: async (runId) =>
      (
        await one<{ live: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM runner_run_attempts
          WHERE run_id = ${runId} AND state = ANY(${RUNNER_CAP_STATES})
        ) AS live`)
      )?.live !== false,
    hasSpentAttempt: async (runId) =>
      (
        await one<{ spent: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM runner_run_attempts
          WHERE run_id = ${runId} AND ${spentAttempt}
        ) AS spent`)
      )?.spent !== false,
    capUsed: (userId, clientId, since) =>
      readOfflineCapUsed(db, RUNNER_CAP_LEDGER, userId, clientId, since),
    runsSince: async (authorizationId, since) => {
      const row = await one<{ runs: string | number }>(sql`
        SELECT COUNT(DISTINCT run_id) AS runs
        FROM runner_run_attempts
        WHERE authorization_id = ${authorizationId} AND created_at > ${since}
          AND (state = ANY(${RUNNER_CAP_STATES}) OR ${spentAttempt})`);
      return row ? Number(row.runs) : Number.POSITIVE_INFINITY;
    },
  };
}

// Built with the query builder, not `sql`, so the auth hub's in-memory Kysely fake can run them.
type RunnerTables = {
  runner_client_bindings: { runner_client_id: string; status: string };
  runner_run_authorizations: {
    user_id: number;
    runner_client_id: string;
    revoked_at: Date | null;
    revoked_reason: string | null;
  };
};

/** The runner client's binding status (`active` | `suspended`), or null when unbound. Pass a primary client. */
export async function readRunnerBindingStatus(
  db: Kysely<DB>,
  clientId: string
): Promise<string | null> {
  const row = await db
    .withTables<RunnerTables>()
    .selectFrom('runner_client_bindings')
    .select('status')
    .where('runner_client_id', '=', clientId)
    .executeTakeFirst();
  return row?.status ?? null;
}

type RunnerGrantTables = {
  runner_run_authorizations: {
    id: string;
    user_id: number;
    runner_client_id: string;
    created_at: Date;
    expires_at: Date;
    revoked_at: Date | null;
    handle_hash: string | null;
  };
};

export interface RunnerAuthorizationForGrant {
  id: string;
  userId: number;
  runnerClientId: string;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  /** Lowercase hex SHA-256 of the handle, or null until the runner sets it. */
  handleHash: string | null;
}

/** The run authorization the auth hub's runner grant reads, by id. Pass a primary client. */
export async function readRunnerAuthorizationForGrant(
  db: Kysely<DB>,
  id: string
): Promise<RunnerAuthorizationForGrant | null> {
  const row = await db
    .withTables<RunnerGrantTables>()
    .selectFrom('runner_run_authorizations')
    .select([
      'id',
      'user_id',
      'runner_client_id',
      'created_at',
      'expires_at',
      'revoked_at',
      'handle_hash',
    ])
    .where('id', '=', id)
    .executeTakeFirst();
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    runnerClientId: row.runner_client_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    handleHash: row.handle_hash,
  };
}

/**
 * Lock a run authorization's row for share inside the caller's transaction and read whether it is still
 * live: a revoke (an UPDATE) waits for the transaction, and one that committed first is seen. Null when
 * the row is gone.
 */
export async function lockRunnerAuthorizationForMint(
  trx: Kysely<DB>,
  id: string
): Promise<{ revokedAt: Date | null; expiresAt: Date } | null> {
  const row = await trx
    .withTables<RunnerGrantTables>()
    .selectFrom('runner_run_authorizations')
    .select(['revoked_at', 'expires_at'])
    .where('id', '=', id)
    .forShare()
    .executeTakeFirst();
  return row ? { revokedAt: row.revoked_at, expiresAt: row.expires_at } : null;
}

export type RunnerAuthorizationRevokeReason =
  | 'offline_declined'
  | 'disconnected'
  | 'banned'
  | 'deleted'
  | 'memorialized'
  | 'handle_mismatch';

/**
 * Revoke every live run authorization the user gave the runner client, or every runner client
 * when `clientId` is null; returns how many.
 */
export async function revokeRunnerAuthorizations(
  db: Kysely<DB>,
  opts: {
    userId: number;
    clientId: string | null;
    reason: RunnerAuthorizationRevokeReason;
    now?: Date;
  }
): Promise<number> {
  let query = db
    .withTables<RunnerTables>()
    .updateTable('runner_run_authorizations')
    .set({ revoked_at: opts.now ?? new Date(), revoked_reason: opts.reason })
    .where('user_id', '=', opts.userId)
    .where('revoked_at', 'is', null);
  if (opts.clientId !== null) query = query.where('runner_client_id', '=', opts.clientId);
  const result = await query.executeTakeFirst();
  return Number(result.numUpdatedRows);
}
