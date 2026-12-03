import { sql, type Kysely } from 'kysely';
import type { Generated, Timestamp } from '../moderator-db/types';
import { getModeratorDb } from '../moderator-db';
import { auditRows } from '../run-audit';
import { V3_LAB_LIMITS } from '$lib/v3-lab';

/** Hand-declared: the table is hand-applied (`apps/moderator/v3-lab/schema.sql`), not pulled. */
export type V3LabTables = {
  v3_lab_run: {
    id: Generated<string>;
    created_at: Generated<Timestamp>;
    moderator_id: number;
    image_id: number;
    head_sha: string;
    status: Generated<'pending' | 'submitted' | 'submit-failed' | 'refused'>;
    workflow_id: string | null;
    workflow_status: string | null;
    completed_at: Timestamp | null;
    tripped: Generated<boolean>;
    breaker_reset_at: Timestamp | null;
    breaker_reset_by: number | null;
  };
};

export type V3LabDb = Kysely<V3LabTables>;

export const labDb = (): V3LabDb =>
  getModeratorDb().withTables<V3LabTables>() as unknown as V3LabDb;

export const UNKNOWN_SUBMIT = 'unknown-submit';
const ABANDONED = 'abandoned';
const NOT_SENT = 'not-sent';

export type ReserveRefusal = 'breaker' | 'moderator-hourly' | 'global-daily';

/**
 * Writes one row per requested image, or none: `pending` for each it will submit, `refused` for the
 * rest. Every row counts toward the limits. The rows ARE the counters and the breaker, so the
 * checks and the insert share one transaction under an advisory lock.
 */
export async function reserveRuns(
  db: V3LabDb,
  moderatorId: number,
  requested: { imageId: number; refused: boolean }[],
  headSha: string
): Promise<
  { ok: true; runs: { id: string; imageId: number }[] } | { ok: false; reason: ReserveRefusal }
> {
  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext('v3_lab_run'))`.execute(trx);
    // A `pending` row older than any submit can run is one whose process died: it may have spent.
    await trx
      .updateTable('v3_lab_run')
      .set({
        status: 'submit-failed',
        workflow_status: ABANDONED,
        tripped: true,
        completed_at: sql<Date>`now()`,
      })
      .where('status', '=', 'pending')
      .where('created_at', '<', sql<Date>`now() - interval '10 minutes'`)
      .execute();
    const state = await trx
      .selectFrom('v3_lab_run')
      .select([
        sql<number>`count(*) FILTER (WHERE tripped AND breaker_reset_at IS NULL)::int`.as(
          'tripped'
        ),
        sql<number>`count(*) FILTER (WHERE moderator_id = ${moderatorId}
          AND created_at > now() - interval '1 hour')::int`.as('hourly'),
        sql<number>`count(*) FILTER (WHERE created_at > now() - interval '1 day')::int`.as('daily'),
      ])
      .executeTakeFirstOrThrow();
    if (state.tripped > 0) return { ok: false, reason: 'breaker' } as const;
    if (state.hourly + requested.length > V3_LAB_LIMITS.perModeratorPerHour)
      return { ok: false, reason: 'moderator-hourly' } as const;
    if (state.daily + requested.length > V3_LAB_LIMITS.globalPerDay)
      return { ok: false, reason: 'global-daily' } as const;

    const rows = await trx
      .insertInto('v3_lab_run')
      .values(auditRows(requested, { moderator_id: moderatorId, head_sha: headSha }))
      .returning(['id', 'image_id', 'status'])
      .execute();
    if (rows.length !== requested.length) throw new Error('v3 lab audit insert incomplete');
    return {
      ok: true,
      runs: rows
        .filter((r) => r.status === 'pending')
        .map((r) => ({ id: String(r.id), imageId: r.image_id })),
    } as const;
  });
}

export type RunOutcome =
  | { workflowId: string; workflowStatus: string }
  /** The orchestrator refused the submit (a 4xx): nothing ran. */
  | { rejected: number }
  /** Sent, and no id came back: it may have run, so it trips the breaker. */
  | { unknown: true }
  /** Never sent: `v3_route` stopped routing it to general, or the batch stopped first. */
  | { notSent: 'held' | 'stopped' };

/** Settles a `pending` row. False when it was no longer pending (swept as abandoned meanwhile). */
export async function settleRun(db: V3LabDb, runId: string, outcome: RunOutcome): Promise<boolean> {
  const result = await db
    .updateTable('v3_lab_run')
    .set({
      completed_at: sql<Date>`now()`,
      ...('workflowId' in outcome
        ? {
            status: 'submitted' as const,
            workflow_id: outcome.workflowId,
            workflow_status: outcome.workflowStatus,
          }
        : 'rejected' in outcome
        ? { status: 'submit-failed' as const, workflow_status: `rejected:${outcome.rejected}` }
        : 'unknown' in outcome
        ? { status: 'submit-failed' as const, workflow_status: UNKNOWN_SUBMIT, tripped: true }
        : outcome.notSent === 'held'
        ? { status: 'refused' as const }
        : { status: 'submit-failed' as const, workflow_status: NOT_SENT }),
    })
    .where('id', '=', runId)
    .where('status', '=', 'pending')
    .executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}

export async function isTripped(db: V3LabDb): Promise<boolean> {
  const row = await db
    .selectFrom('v3_lab_run')
    .select(sql<boolean>`bool_or(tripped AND breaker_reset_at IS NULL)`.as('tripped'))
    .executeTakeFirst();
  return !!row?.tripped;
}

export async function trippedRuns(db: V3LabDb) {
  const rows = await db
    .selectFrom('v3_lab_run')
    .select(['id', 'image_id'])
    .where('tripped', '=', true)
    .where('breaker_reset_at', 'is', null)
    .orderBy('id')
    .execute();
  return rows.map((r) => ({ id: String(r.id), imageId: r.image_id }));
}

/** Clears the breaker for exactly the runs the admin was shown. Returns how many it reset. */
export async function resetBreaker(
  db: V3LabDb,
  adminId: number,
  runIds: string[]
): Promise<number> {
  if (!runIds.length) return 0;
  const result = await db
    .updateTable('v3_lab_run')
    .set({ breaker_reset_at: sql<Date>`now()`, breaker_reset_by: adminId })
    .where('id', 'in', runIds)
    .where('tripped', '=', true)
    .where('breaker_reset_at', 'is', null)
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
}
