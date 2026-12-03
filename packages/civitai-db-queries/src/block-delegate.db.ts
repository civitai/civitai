import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  readAppBlock,
  readOfflineCapUsed,
  readOfflineConsent,
  readRunnerClient,
  type OfflineCapLedger,
  type RunnerAppBlockRow,
  type RunnerClientRow,
  type RunnerConsentRow,
} from './recipe-runner.db';

// Delegated agent access to one App Block. The tables (`block_delegate_*`) are `@no-type` (raw SQL
// only), applied by hand in migration `20280103120000_block_delegate_mint`. A delegate client has
// the same shape as a runner client (`isRunnerClient`) but is bound through its own table, so the
// two token kinds never share a client.

export interface DelegateBindingRow {
  appBlockId: string;
  status: string;
}

/** Reads the delegate mint and every delegate request need. Pass a primary client. */
export interface DelegateGrantReads {
  client(clientId: string): Promise<RunnerClientRow | null>;
  binding(clientId: string): Promise<DelegateBindingRow | null>;
  /** Whether the client also holds a runner binding, of any status. */
  hasRunnerBinding(clientId: string): Promise<boolean>;
  appBlock(appBlockId: string): Promise<RunnerAppBlockRow | null>;
  consent(userId: number, clientId: string): Promise<RunnerConsentRow | null>;
  /** Spend counted against the offline cap since `since`, for (user, client). */
  capUsed(userId: number, clientId: string, since: Date): Promise<number>;
}

/** Attempt states that hold or spent budget. `failed` is counted at its charge. */
export const DELEGATE_CAP_STATES = ['reserved', 'unknown', 'submitted', 'settled'];
const DELEGATE_CAP_LEDGER: OfflineCapLedger = {
  table: sql`block_delegate_attempts`,
  clientColumn: sql`delegate_client_id`,
  capStates: DELEGATE_CAP_STATES,
};

export function delegateGrantReads(db: Kysely<DB>): DelegateGrantReads {
  const one = async <T>(query: RawBuilder<T>): Promise<T | null> => {
    const { rows } = await query.execute(db);
    return (rows[0] as T | undefined) ?? null;
  };
  return {
    client: (clientId) => readRunnerClient(db, clientId),
    binding: (clientId) =>
      one<DelegateBindingRow>(sql`
        SELECT app_block_id AS "appBlockId", status
        FROM block_delegate_bindings WHERE client_id = ${clientId}`),
    hasRunnerBinding: async (clientId) =>
      (
        await one<{ bound: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM runner_client_bindings WHERE runner_client_id = ${clientId}
        ) AS bound`)
      )?.bound !== false,
    appBlock: (appBlockId) => readAppBlock(db, appBlockId),
    consent: (userId, clientId) => readOfflineConsent(db, userId, clientId),
    capUsed: (userId, clientId, since) =>
      readOfflineCapUsed(db, DELEGATE_CAP_LEDGER, userId, clientId, since),
  };
}

// Built with the query builder, not `sql`, so the auth hub's in-memory Kysely fake can run it.
type DelegateTables = {
  block_delegate_bindings: { client_id: string; status: string };
};

/** The delegate client's binding status (`active` | `suspended`), or null when unbound. Pass a primary client. */
export async function readDelegateBindingStatus(
  db: Kysely<DB>,
  clientId: string
): Promise<string | null> {
  const row = await db
    .withTables<DelegateTables>()
    .selectFrom('block_delegate_bindings')
    .select('status')
    .where('client_id', '=', clientId)
    .executeTakeFirst();
  return row?.status ?? null;
}
