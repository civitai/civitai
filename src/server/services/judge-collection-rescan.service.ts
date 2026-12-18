import { Prisma } from '@prisma/client';
import { NsfwLevel } from '~/server/common/enums';
import { RESCAN_OF_SCANNED_KEY } from '~/server/common/image-visibility';
import { hasScanWorkflowSql, legacyJudgeRatingSeedSql } from '~/server/common/judge-rating';
import { dbWrite } from '~/server/db/client';
import { IMAGE_RESCAN_RETRY_LIMIT } from '~/server/services/image-scan-failure';
import { ImageIngestionStatus } from '~/shared/utils/prisma/enums';

/**
 * Never scanned, over `Image` aliased `alias`: `Scanned` with no scan workflow, or waiting for a
 * manual level (`PendingManualAssignment`, which uploads to judge-rated collections got before
 * they were scanned).
 */
export const neverScannedImageSql = (alias: string) => {
  const i = Prisma.raw(`"${alias}"`);
  return Prisma.sql`(
    (${i}.ingestion = ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"
      AND NOT ${hasScanWorkflowSql(alias)})
    OR ${i}.ingestion = ${ImageIngestionStatus.PendingManualAssignment}::"ImageIngestionStatus"
  )`;
};

/** Never scanned and not blocked: what may be sent to the scan. */
export const rescannableImageSql = (alias: string) => {
  const i = Prisma.raw(`"${alias}"`);
  return Prisma.sql`(${neverScannedImageSql(alias)}
    AND ${i}."blockedFor" IS NULL
    AND ${i}."nsfwLevel" != ${NsfwLevel.Blocked})`;
};

/**
 * Sends never-scanned images to the scan, once, seeding the level the judges applied as a legacy
 * floor in the same statement. `scope` narrows the rows further, over `Image` `i` and its `Post`
 * `p`. An image that is blocked, held for review or already queued or scanning is left alone. One
 * out of rescan retries has failed its scan: a `Scanned` one keeps its state (`spent`), and any
 * other is marked `Error` (`failed`) rather than left in a `Rescan` the scan would never pick up.
 * Returns the ids it queued, marked `Error`, and left `Scanned` out of retries.
 */
export async function queueNeverScannedRescan(imageIds: number[], scope: Prisma.Sql) {
  if (!imageIds.length)
    return { queued: [] as number[], failed: [] as number[], spent: [] as number[] };
  const outOfRetries = Prisma.sql`COALESCE((i."scanJobs"->>'retryCount')::int, 0) >= ${IMAGE_RESCAN_RETRY_LIMIT}`;
  const scannedOutOfRetries = Prisma.sql`(i.ingestion = ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus" AND ${outOfRetries})`;
  const ids = Prisma.join(imageIds);
  const eligible = Prisma.sql`p.id = i."postId"
      AND ${scope}
      AND ${rescannableImageSql('i')}
      AND i."needsReview" IS NULL`;
  const spent = (
    await dbWrite.$queryRaw<{ id: number }[]>`
      SELECT i.id FROM "Image" i, "Post" p
      WHERE i.id IN (${ids}) AND ${eligible} AND ${scannedOutOfRetries}
    `
  ).map((r) => r.id);
  const rows = await dbWrite.$queryRaw<{ id: number; ingestion: ImageIngestionStatus }[]>`
    UPDATE "Image" i
    SET
      "metadata" = ${legacyJudgeRatingSeedSql('i', Prisma.sql`p."collectionId"`)},
      ingestion = CASE WHEN ${outOfRetries}
        THEN ${ImageIngestionStatus.Error}::"ImageIngestionStatus"
        ELSE ${ImageIngestionStatus.Rescan}::"ImageIngestionStatus"
      END,
      "scanJobs" = CASE WHEN i.ingestion <> ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"
        THEN i."scanJobs"
        ELSE COALESCE(i."scanJobs", '{}'::jsonb) || jsonb_build_object(${RESCAN_OF_SCANNED_KEY}::text, TRUE)
      END,
      "updatedAt" = NOW()
    FROM "Post" p
    WHERE i.id IN (${ids}) AND ${eligible} AND NOT ${scannedOutOfRetries}
    RETURNING i.id, i.ingestion
  `;
  const queued = rows.filter((r) => r.ingestion === ImageIngestionStatus.Rescan).map((r) => r.id);
  const failed = rows.filter((r) => r.ingestion === ImageIngestionStatus.Error).map((r) => r.id);
  if (queued.length) {
    await dbWrite.$executeRaw`
      INSERT INTO "JobQueue" (type, "entityType", "entityId")
      SELECT 'ImageScan'::"JobQueueType", 'Image'::"EntityType", id
      FROM unnest(ARRAY[${Prisma.join(queued)}]::int[]) AS id
      ON CONFLICT DO NOTHING
    `;
  }
  return { queued, failed, spent };
}
