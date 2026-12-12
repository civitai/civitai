import { dbWrite } from '~/server/db/client';
import { chunk } from 'lodash-es';
import { Prisma } from '@prisma/client';
import { notWithheldImageSql } from '@civitai/shared/retracted-media-tier';
import { EntityType, JobQueueType } from '~/shared/utils/prisma/enums';

export async function enqueueJobs(
  jobs: { entityId: number; entityType: EntityType; type: JobQueueType }[],
  db: Prisma.TransactionClient = dbWrite
) {
  if (!jobs?.length) return;

  const batches = chunk(jobs, 500);
  for (const batch of batches) {
    await db.$executeRaw`
      INSERT INTO "JobQueue" ("entityId", "entityType", "type")
      VALUES ${Prisma.join(
        batch.map(
          ({ entityId, entityType, type }) =>
            Prisma.sql`(${entityId}::integer, ${entityType}::"EntityType", ${type}::"JobQueueType")`
        )
      )}
      ON CONFLICT DO NOTHING;
    `;
  }
}

/**
 * Drop the ImageScan JobQueue rows for images that have reached a terminal scan
 * outcome (Scanned/Blocked). Called from the scan-result webhook so completed
 * scans clean up immediately instead of lingering as stale rows the ingest-images
 * cron has to prune — stale rows bloat the queue and starve fresh work. Idempotent
 * (composite-PK delete); safe to call with ids that were never queued. Error scans
 * are intentionally left in place so the cron can retry them.
 */
export async function removeImageScanJobQueue(imageIds: number[]) {
  if (!imageIds.length) return;

  await dbWrite.$executeRaw`
    DELETE FROM "JobQueue"
    WHERE type = ${JobQueueType.ImageScan}::"JobQueueType"
      AND "entityType" = ${EntityType.Image}::"EntityType"
      AND "entityId" = ANY(${imageIds})
  `;
}

/**
 * Settle an image's ImageScan JobQueue row once its scan verdict is written. A verdict the withheld
 * fence refused (`refused` set) leaves the row unscanned, and nothing re-queues it when the withhold
 * is released, so its row is parked instead of dropped: `data` marks it, the ingest-images pull
 * skips it, and `unparkReleasedImageScans` clears the mark once nothing withholds the image.
 * Un-parking only lets the image be scanned again; the verdict it gets is fenced as before.
 */
export async function settleImageScanJobQueue(imageId: number, { refused }: { refused?: unknown }) {
  if (refused === undefined) return removeImageScanJobQueue([imageId]);

  await dbWrite.$executeRaw`
    INSERT INTO "JobQueue" ("entityId", "entityType", "type", "data")
    VALUES (
      ${imageId}::integer, ${EntityType.Image}::"EntityType", ${JobQueueType.ImageScan}::"JobQueueType",
      jsonb_build_object('withheldRefusedAt', now())
    )
    ON CONFLICT ("entityType", "entityId", "type")
    DO UPDATE SET "data" = jsonb_build_object('withheldRefusedAt', now())
  `;
}

/**
 * Re-check up to `limit` parked ImageScan rows, least recently checked first, and un-park those
 * whose image nothing withholds from a moderator without the CSAM grant (every leg counts). A row
 * still withheld is stamped as checked, so it goes to the back and the others get their turn.
 */
export async function unparkReleasedImageScans(limit = 100) {
  const [result] = await dbWrite.$queryRaw<{ checked: number; unparked: number }[]>`
    WITH parked AS (
      SELECT "entityId" FROM "JobQueue"
      WHERE type = ${JobQueueType.ImageScan}::"JobQueueType"
        AND "entityType" = ${EntityType.Image}::"EntityType"
        AND "data" ? 'withheldRefusedAt'
      ORDER BY COALESCE("data"->>'withheldCheckedAt', "data"->>'withheldRefusedAt')
      LIMIT ${limit}
    ),
    settled AS (
      UPDATE "JobQueue" jq SET "data" = CASE
          WHEN ${Prisma.raw(notWithheldImageSql('jq."entityId"', { csamReview: false }))} THEN NULL
          ELSE jq."data" || jsonb_build_object('withheldCheckedAt', now())
        END
      FROM parked p
      WHERE jq.type = ${JobQueueType.ImageScan}::"JobQueueType"
        AND jq."entityType" = ${EntityType.Image}::"EntityType"
        AND jq."entityId" = p."entityId"
      RETURNING jq."data"
    )
    SELECT count(*)::int AS checked, count(*) FILTER (WHERE "data" IS NULL)::int AS unparked
    FROM settled
  `;
  return result ?? { checked: 0, unparked: 0 };
}
