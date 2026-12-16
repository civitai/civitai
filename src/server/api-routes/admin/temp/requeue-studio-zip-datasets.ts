import { sql } from 'kysely';
import * as z from 'zod';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import {
  DATASET_UNAVAILABLE_REASONS,
  failedReason,
} from '~/server/services/orchestrator/training/studio-dataset-archive.service';
import { booleanString } from '~/utils/zod-helpers';

/**
 * Puts back in the archive-studio-training-datasets queue the Studio dataset placeholders it gave up
 * on for `reason`, from before it could copy an in-app trainer run's zip (also once the workflow is
 * gone) or record why an upload failed. Each is retried by the job; one that still has no usable
 * dataset is marked unavailable again, and Private.
 *
 * GET /api/admin/temp/requeue-studio-zip-datasets?token=<WEBHOOK_TOKEN>
 *   &reason=<one of REQUEUEABLE_REASONS>   (default "run has no blob dataset"; "failed" matches every
 *                                          "failed: <message>" reason)
 *   &dryRun=true|false   (default true)
 *   &limit=500           rows per call (default 500, max 5000)
 */

const FAILED = 'failed';
const REQUEUEABLE_REASONS = [...Object.values(DATASET_UNAVAILABLE_REASONS), FAILED] as const;

const schema = z.object({
  reason: z.enum(REQUEUEABLE_REASONS).default(DATASET_UNAVAILABLE_REASONS.noBlobDataset),
  dryRun: booleanString().default(true),
  limit: z.coerce.number().int().min(1).max(5000).default(500),
});

export default WebhookEndpoint(async (req, res) => {
  const { reason, dryRun, limit } = schema.parse(req.query);

  const placeholders = kyselyWrite
    .selectFrom('ModelFile')
    .select('id')
    .where('type', '=', 'Training Data')
    .where('sizeKB', '=', 0)
    .where(sql<boolean>`url = metadata->>'selectedEpochUrl'`)
    .where(
      reason === FAILED
        ? sql<boolean>`metadata->'datasetArchive'->>'reason' LIKE ${failedReason('%')}`
        : sql<boolean>`metadata->'datasetArchive'->>'reason' = ${reason}`
    )
    .orderBy('id', 'desc')
    .limit(limit);

  if (dryRun) {
    const rows = await placeholders.execute();
    return res.status(200).json({ dryRun, matched: rows.length, ids: rows.map((row) => row.id) });
  }

  const updated = await kyselyWrite
    .updateTable('ModelFile')
    .set({
      metadata: sql`metadata - 'datasetArchive' - 'datasetArchiveAttempts'`,
    })
    .where('id', 'in', placeholders)
    .returning('id')
    .execute();

  return res
    .status(200)
    .json({ dryRun, requeued: updated.length, ids: updated.map((row) => row.id) });
});
