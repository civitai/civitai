import { Prisma } from '@prisma/client';
import * as z from 'zod';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { earlierScanStandsSql, RESTORED_SCAN_DROPPED_KEYS } from '~/server/common/image-visibility';
import { dbWrite } from '~/server/db/client';
import { IMAGE_RESCAN_RETRY_LIMIT } from '~/server/services/image-scan-failure';
import { queueCdnAccessSyncWhen } from '~/server/services/image-scan-pipeline';
import { queueImageSearchIndexUpdate } from '~/server/services/image.service';
import { bustCachesForPosts } from '~/server/services/post.service';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import { booleanString, commaDelimitedNumberArray } from '~/utils/zod-helpers';

/**
 * Puts named images that a failed rescan left at `Error` back to `Scanned`, keeping the recorded
 * failure, and requeues them for the search index and CDN access. Only an image whose earlier scan
 * stands (`earlierScanStandsSql`) and whose rescan failed (a recorded scan error, or its retries
 * spent) is restored; the others are reported and left alone. Like the automatic restores, it drops
 * the failed attempt's `workflowId`, so the image reads as never scanned again. A dry run by
 * default; it writes only on a POST with `dryRun=false`.
 *
 * `revert=true` undoes it for the named ids: a row this route restored goes back to `Error` and is
 * taken out of the search index.
 */

const RESTORED_KEY = 'restoredFromRescanError';

const schema = z.object({
  dryRun: booleanString().default(true),
  revert: booleanString().default(false),
  ids: commaDelimitedNumberArray(z.number().int().positive().array().min(1).max(100)),
});

const restorable = Prisma.sql`(
  "ingestion" = 'Error'::"ImageIngestionStatus"
  AND ${earlierScanStandsSql()}
  AND ("scanJobs" ? 'error'
    OR COALESCE(("scanJobs"->>'retryCount')::int, 0) >= ${IMAGE_RESCAN_RETRY_LIMIT})
)`;
const revertable = Prisma.sql`(
  "ingestion" = 'Scanned'::"ImageIngestionStatus" AND "scanJobs" ? ${RESTORED_KEY}::text
)`;

export default WebhookEndpoint(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST')
    return res.status(405).json({ error: 'Method not allowed' });
  const parsed = schema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid query' });
  const { dryRun, revert, ids } = parsed.data;
  if (!dryRun && req.method !== 'POST')
    return res.status(405).json({ error: 'Only a POST may write; a GET is a dry run' });

  const eligible = revert ? revertable : restorable;
  const rows = await dbWrite.$queryRaw<
    { id: number; ingestion: string; eligible: boolean; needsReview: string | null }[]
  >`
    SELECT id, ingestion::text AS ingestion, ${eligible} AS eligible, "needsReview"
    FROM "Image" WHERE id IN (${Prisma.join(ids)})
  `;
  const matched = rows.filter((r) => r.eligible).map((r) => r.id);
  const skipped = rows.filter((r) => !r.eligible).map(({ id, ingestion }) => ({ id, ingestion }));
  const missing = ids.filter((id) => !rows.some((r) => r.id === id));
  // Restored, but still held from other viewers until a moderator settles the review.
  const heldForReview = revert
    ? []
    : rows.filter((r) => r.eligible && r.needsReview).map((r) => r.id);
  if (dryRun || !matched.length)
    return res.status(200).json({ dryRun, revert, matched, skipped, missing, heldForReview });

  // The WHERE repeats the check, so a row that changed since the read is left alone.
  const written = await dbWrite.$queryRaw<{ id: number; postId: number | null }[]>`
    UPDATE "Image"
    SET ingestion = ${revert ? 'Error' : 'Scanned'}::"ImageIngestionStatus",
      "scanJobs" = CASE WHEN ${revert}::boolean THEN "scanJobs" - ${RESTORED_KEY}::text
        ELSE ("scanJobs" - ${RESTORED_SCAN_DROPPED_KEYS}::text[])
          || jsonb_build_object(${RESTORED_KEY}::text, TRUE)
      END
    WHERE id IN (${Prisma.join(matched)}) AND ${eligible}
    RETURNING id, "postId"
  `;
  const writtenIds = written.map((r) => r.id);
  if (writtenIds.length) {
    for (const id of writtenIds)
      await queueCdnAccessSyncWhen(id, Prisma.sql`TRUE`, 'restore-rescan-cdn-sync');
    await queueImageSearchIndexUpdate({
      ids: writtenIds,
      action: revert ? SearchIndexUpdateQueueAction.Delete : SearchIndexUpdateQueueAction.Update,
    });
    const postIds = [...new Set(written.map((r) => r.postId).filter((id): id is number => !!id))];
    if (postIds.length) await bustCachesForPosts(postIds);
  }
  console.log(
    `restore-rescan-errored-images: revert=${revert} written=${writtenIds.join(',') || 'none'}`
  );
  return res
    .status(200)
    .json({ dryRun, revert, written: writtenIds, skipped, missing, heldForReview });
});
