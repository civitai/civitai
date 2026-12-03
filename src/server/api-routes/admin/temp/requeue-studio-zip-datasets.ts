import { sql } from 'kysely';
import * as z from 'zod';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import { booleanString } from '~/utils/zod-helpers';

/**
 * Puts back in the archive-studio-training-datasets queue the Studio dataset placeholders it gave up
 * on as "run has no blob dataset" before it could copy an in-app trainer run's zip. Each is retried
 * by the job; one whose run has no usable zip is marked unavailable again.
 *
 * GET /api/admin/temp/requeue-studio-zip-datasets?token=<WEBHOOK_TOKEN>
 *   &dryRun=true|false   (default true)
 *   &limit=500           rows per call (default 500, max 5000)
 */

const schema = z.object({
  dryRun: booleanString().default(true),
  limit: z.coerce.number().int().min(1).max(5000).default(500),
});

const GAVE_UP_REASON = 'run has no blob dataset';

export default WebhookEndpoint(async (req, res) => {
  const { dryRun, limit } = schema.parse(req.query);

  const placeholders = kyselyWrite
    .selectFrom('ModelFile')
    .select('id')
    .where('type', '=', 'Training Data')
    .where('sizeKB', '=', 0)
    .where(sql<boolean>`url = metadata->>'selectedEpochUrl'`)
    .where(sql<boolean>`metadata->'datasetArchive'->>'reason' = ${GAVE_UP_REASON}`)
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
