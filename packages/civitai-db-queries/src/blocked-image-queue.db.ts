import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { BLOCKED_IMAGE_DELETE_QUEUE } from '@civitai/shared/account-deletion-grace';
import { releaseModeratorPendingDeletes } from './pending-deletes.db';

// Literals, not parameters: Prisma binds a string as text, which an enum column refuses.
const QUEUE_TYPE = sql.lit(BLOCKED_IMAGE_DELETE_QUEUE.type);
const QUEUE_ENTITY = sql.lit(BLOCKED_IMAGE_DELETE_QUEUE.entityType);

/**
 * Clears the images' pending blocked-image purge. `create_job_queue_record` is ON CONFLICT DO NOTHING
 * and `remove-blocked-images` counts its retention window from the queue row's `createdAt`, so a row
 * left behind by an unblock makes a later re-block inherit the *original* block's clock: the image can
 * then be deleted with no retention at all. Call this from anything that takes an image out of
 * `Blocked` or clears its `blockedFor`. A lift also releases the moderator's pending delete its
 * child-safety case kept.
 */
export async function dropBlockedImageDeleteQueue(db: Kysely<DB>, imageIds: number[]) {
  if (!imageIds.length) return;
  await sql`
    DELETE FROM "JobQueue"
    WHERE type = ${QUEUE_TYPE} AND "entityType" = ${QUEUE_ENTITY}
      AND "entityId" = ANY(${imageIds}::int[])
  `.execute(db);
  await releaseModeratorPendingDeletes(db, imageIds);
}

/**
 * Re-queues images that stay blocked with the clock starting now, as a fresh block would: a lift kept
 * blocked while the owner is deleted must not inherit the original block's time. One statement, so a
 * failure cannot leave an image with no queue row.
 */
export async function restartBlockedImageDeleteClock(db: Kysely<DB>, imageIds: number[]) {
  if (!imageIds.length) return;
  await sql`
    INSERT INTO "JobQueue" ("entityId", "entityType", type)
    SELECT id, ${QUEUE_ENTITY}, ${QUEUE_TYPE} FROM unnest(${imageIds}::int[]) AS id
    ON CONFLICT ("entityType", "entityId", type) DO UPDATE SET "createdAt" = now()
  `.execute(db);
}
