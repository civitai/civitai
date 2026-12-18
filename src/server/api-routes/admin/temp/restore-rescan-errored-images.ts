import { Prisma } from '@prisma/client';
import * as z from 'zod';
import { NsfwLevel, SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { queueImageSearchIndexUpdate } from '~/server/services/image.service';
import { bustCachesForPosts } from '~/server/services/post.service';
import { JUDGE_RATING_METADATA_KEY } from '~/shared/utils/block-provenance-metadata';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import { booleanString, commaDelimitedNumberArray } from '~/utils/zod-helpers';

/**
 * Puts named images that a failed rescan left at `Error` back to `Scanned`, keeping the recorded
 * failure, and requeues them for the search index and CDN access. Only an image with an earlier
 * scan (`scannedAt`), no block, and a level not below a judge's rating is restored; the others are
 * reported and left alone. A GET is a dry run.
 *
 * `revert=true` undoes it for the named ids: a `Scanned` row carrying a scan error goes back to
 * `Error` and is taken out of the search index.
 */

const schema = z.object({
  dryRun: booleanString().default(true),
  revert: booleanString().default(false),
  ids: commaDelimitedNumberArray(z.number().int().positive().array().min(1).max(100)),
});

const restorable = Prisma.sql`(
  i.ingestion = 'Error'::"ImageIngestionStatus"
  AND i."scannedAt" IS NOT NULL
  AND i."scanJobs" ? 'error'
  AND i."blockedFor" IS NULL
  AND i."nsfwLevel" NOT IN (0, ${NsfwLevel.Blocked})
  AND i."nsfwLevel" >= COALESCE((i.metadata->${JUDGE_RATING_METADATA_KEY}::text->>'nsfwLevel')::int, 0)
)`;
const revertable = Prisma.sql`(
  i.ingestion = 'Scanned'::"ImageIngestionStatus" AND i."scanJobs" ? 'error'
)`;

export default WebhookEndpoint(async (req, res) => {
  const parsed = schema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid query' });
  const { dryRun, revert, ids } = parsed.data;
  if (!dryRun && req.method !== 'POST')
    return res.status(405).json({ error: 'Only a POST may write; a GET is a dry run' });

  const eligible = revert ? revertable : restorable;
  const rows = await dbWrite.$queryRaw<
    { id: number; ingestion: string; eligible: boolean; needsReview: string | null }[]
  >`
    SELECT i.id, i.ingestion::text AS ingestion, ${eligible} AS eligible, i."needsReview"
    FROM "Image" i WHERE i.id IN (${Prisma.join(ids)})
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
    UPDATE "Image" i
    SET ingestion = ${revert ? 'Error' : 'Scanned'}::"ImageIngestionStatus"
    WHERE i.id IN (${Prisma.join(matched)}) AND ${eligible}
    RETURNING i.id, i."postId"
  `;
  const writtenIds = written.map((r) => r.id);
  if (writtenIds.length) {
    await dbWrite.$queryRaw`
      SELECT queue_cdn_access_sync(id, 'Image', NULL)::text AS queued
      FROM "Image" WHERE id IN (${Prisma.join(writtenIds)})
    `;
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
