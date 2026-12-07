import { sql, type Kysely } from 'kysely';
import { notOwnerWrittenSql } from '@civitai/shared/minor-review-activity';
import type { DB } from '@civitai/db-schema/kysely';
import type { ReviewTier } from '@civitai/shared/review-batch';
import {
  LIKENESS_REQUEST_ACTIVITY,
  writeLikenessMark,
} from '@civitai/db-queries/image-removal-confirmation';
import { logToAxiom } from './axiom';
import { dbRead, dbWrite } from './db';
import { usersByIds } from './users.service';

// Append-only: every call is one row, so repeating an action on the same entity keeps both events.
// Best-effort — failures are logged, never thrown.
//
// `onConflict(doNothing)` names NO target on purpose, matching the main app and the auth hub: a targetless
// clause is valid whether or not a unique index exists, so this works both before and after the migration
// that drops ModActivity's (activity, entityType, entityId) unique index. Naming the target would fail with
// 42P10 once that index goes; omitting the clause fails with 23505 until it does. Do not add a target.
export async function recordModActivity(input: ModActivityInsert): Promise<void> {
  try {
    await insertModActivity(input);
  } catch (e) {
    console.error('[mod-activity] failed to record', { ...input, error: e });
  }
}

/**
 * Marks an image removed for a likeness/DMCA request. The main app's appeal-decision-records sweep
 * deletes the image's appeal training copies by this row. Retried like the main app's
 * `trackLikenessRequests`; a mark that never lands is logged as `likeness-request-mark-failed`.
 */
export const recordLikenessRequest = (
  userId: number,
  imageId: number,
  retry?: { tries?: number; backoffMs?: number }
) =>
  writeLikenessMark(
    () =>
      insertModActivityBatch(dbWrite, {
        userId,
        entityType: 'image',
        entityIds: [imageId],
        activity: LIKENESS_REQUEST_ACTIVITY,
      }),
    (e, tries) =>
      logToAxiom({
        type: 'error',
        name: 'likeness-request-mark-failed',
        message: `1 image after ${tries} tries: ${e instanceof Error ? e.message : String(e)}`,
      }),
    retry
  );

type ModActivityInsert = {
  userId: number;
  entityType: string | null;
  entityId: number | null;
  activity: string;
  credential?: 'sheet' | 'web';
  /** The review batch a view was served from, by its hash: the id itself is the link's secret. */
  review?: { batchHash: string; tier: ReviewTier; declared: boolean };
  /** What the action decided (`ModActivity.details`): `setNsfwLevel` is `{ from, to }`. */
  details?: Record<string, unknown>;
};

/** The same row, throwing when it is not written: for a caller that must not go on without it. */
export async function insertModActivity(
  input: ModActivityInsert,
  db: Kysely<DB> = dbWrite
): Promise<number> {
  const row = await db
    .insertInto('ModActivity')
    .values({
      userId: input.userId,
      entityType: input.entityType,
      entityId: input.entityId,
      activity: input.activity,
      // Named only when set, so no other writer depends on the column.
      ...(input.credential ? { credential: input.credential } : {}),
      ...(input.details ? { details: JSON.stringify(input.details) } : {}),
      ...(input.review
        ? {
            reviewBatchId: input.review.batchHash,
            reviewTier: input.review.tier,
            declaredSuspect: input.review.declared,
          }
        : {}),
    })
    .onConflict((oc) => oc.doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!row) throw new Error(`ModActivity ${input.activity} row was not written`);
  return row.id;
}

/** Read from the primary, so a row just written is seen. */
export async function modActivityRowExists(id: number): Promise<boolean> {
  const row = await dbWrite
    .selectFrom('ModActivity')
    .select('id')
    .where('id', '=', id)
    .executeTakeFirst();
  return !!row;
}

/**
 * The same row, once per entity, in one statement — for an action that writes many rows at once.
 *
 * 🔴 IT LIVES HERE RATHER THAN AS A LOOP AT THE CALL SITE SO THE `onConflict` ABOVE STAYS IN ONE
 * PLACE. That targetless clause is the whole subtlety of this module (read its comment before
 * touching either function), and a caller that open-codes its own insert to batch is a second copy
 * of it that will not be updated when the unique index is dropped.
 *
 * Best-effort and never throws, exactly like the single-row form: the audit row is a record OF a
 * write that already succeeded, so failing the operator's action because the log failed would turn
 * a completed bulk triage into an error message.
 *
 * An empty list is a no-op rather than an empty `INSERT`, which Kysely compiles to invalid SQL.
 */
export async function recordModActivityBatch(input: {
  userId: number;
  entityType: string | null;
  entityIds: readonly number[];
  activity: string;
}): Promise<void> {
  try {
    await insertModActivityBatch(dbWrite, input);
  } catch (e) {
    console.error('[mod-activity] failed to record batch', { ...input, error: e });
  }
}

/** `recordModActivityBatch` on a caller's transaction, and throwing: a failed insert has already
 *  aborted that transaction, so swallowing it would only move the error to the commit. */
export async function insertModActivityBatch(
  db: Kysely<DB>,
  input: {
    userId: number;
    entityType: string | null;
    entityIds: readonly number[];
    activity: string;
    details?: Record<string, unknown>;
    /** Stamp each row when it is written, not at transaction start: after a row lock it waited on. */
    stampOnWrite?: boolean;
  }
): Promise<void> {
  if (!input.entityIds.length) return;
  await db
    .insertInto('ModActivity')
    .values(
      input.entityIds.map((entityId) => ({
        userId: input.userId,
        entityType: input.entityType,
        entityId,
        activity: input.activity,
        ...(input.details ? { details: JSON.stringify(input.details) } : {}),
        ...(input.stampOnWrite ? { createdAt: sql<Date>`clock_timestamp()` } : {}),
      }))
    )
    .onConflict((oc) => oc.doNothing())
    .execute();
}

export type ModActivityRow = {
  id: number;
  activity: string;
  entityType: string | null;
  entityId: number | null;
  createdAt: Date;
  moderatorId: number | null;
  moderatorUsername: string | null;
  /** The entity's owner wrote it (an owner's own minor flag or review request), not a moderator. */
  byOwner: boolean;
};

/**
 * Moderator actions against entities of one type, newest first.
 *
 * 🔴 SCOPED BY `entityType` AS WELL AS ID, AND THAT IS NOT AN OPTIMISATION. Entity ids are per-type, so
 * an id-only read returns the report, image and user rows that happen to share the number and presents
 * them as this entity's history — the defect the Retool original shipped. The index is
 * (entityType, entityId, createdAt), so the scoping is also what makes this an index scan.
 */
export async function getModActivityFor(
  entityType: string,
  entityIds: number[],
  limit = 50
): Promise<{ rows: ModActivityRow[]; truncated: boolean }> {
  if (!entityIds.length) return { rows: [], truncated: false };

  const rows = await dbRead
    .selectFrom('ModActivity')
    .select(['id', 'activity', 'entityType', 'entityId', 'createdAt', 'userId'])
    .select(sql<boolean>`NOT ${sql.raw(notOwnerWrittenSql('"ModActivity"'))}`.as('byOwner'))
    .where('entityType', '=', entityType)
    .where('entityId', 'in', entityIds)
    .orderBy('createdAt', 'desc')
    .limit(limit + 1)
    .execute();

  return { rows: await withModerators(rows.slice(0, limit)), truncated: rows.length > limit };
}

/** Swaps a raw row's `userId` for who acted, with one user read for the whole batch. */
export async function withModerators<R extends { userId: number | null }>(rows: R[]) {
  const byId = await usersByIds(rows.map((r) => r.userId ?? 0));
  return rows.map(({ userId, ...row }) => ({
    ...row,
    moderatorId: userId,
    moderatorUsername: userId ? byId.get(userId)?.username ?? null : null,
  }));
}

/**
 * The most recent `activity` recorded against one entity, and the moderator who did it — "banned by" on
 * the user report queue. Rides `ModActivity_entityType_entityId_createdAt_idx`. Null when nothing was
 * recorded, which is not the same as nobody: a ban made before ModActivity existed has no row.
 */
export async function lastModActivity(entityType: string, entityId: number, activity: string) {
  const row = await dbRead
    .selectFrom('ModActivity as m')
    .leftJoin('User as u', 'u.id', 'm.userId')
    .select(['m.userId', 'u.username', 'm.createdAt'])
    .where('m.entityType', '=', entityType)
    .where('m.entityId', '=', entityId)
    .where('m.activity', '=', activity)
    .orderBy('m.createdAt', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row ? { moderatorId: row.userId, moderator: row.username, at: row.createdAt } : null;
}
