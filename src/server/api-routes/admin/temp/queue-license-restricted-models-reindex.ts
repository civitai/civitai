import { Prisma } from '@prisma/client';
import * as z from 'zod';
import { baseModelRecords } from '~/shared/constants/basemodel.constants';
import { nonCommercialBaseModels, sameLicenseBaseModels } from '~/server/common/constants';
import { dbRead } from '~/server/db/client';
import {
  queueModelsReindex,
  queueModelsReindexSchema,
} from '~/server/search-index/queue-models-reindex';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';

/**
 * Queue every model with a version on a license-restricted base model for a models-index rewrite.
 *
 * Hidden admin route. Guarded by WEBHOOK_TOKEN via `?token=` query param.
 *
 * Purpose: the indexer now writes `permissions.allowCommercialUse` as the model page shows it
 * (non-commercial bases force [None]), but only on documents it rewrites. Same-license bases are
 * included because their documents may have been written with the creator's merge term forced off.
 * Every document whose card version is on such a base is a model with a version on one, so this
 * set covers them; models on other bases already index what they show.
 *
 * Usage:
 *   POST /api/admin/temp/queue-license-restricted-models-reindex?token=$WEBHOOK_TOKEN&dryRun=false
 *
 * Params (query):
 *   dryRun    - default true. Report the id count and the current queue depth, queue nothing.
 *   chunkSize - default 1000. Ids per queueUpdate call.
 *   baseModel - optional. Queue the models with a version on this base model instead, whatever its
 *               licence: for a base whose licence just stopped being restricted, which the default
 *               set no longer includes.
 *
 * The response is read back from the queue; what `landed` proves is in `queueModelsReindex`.
 */

const knownBaseModels = new Set(baseModelRecords.map((r) => r.name));
export const routeSchema = queueModelsReindexSchema.extend({
  baseModel: z
    .string()
    .refine((name) => knownBaseModels.has(name), 'not a base model')
    .optional(),
});

export function reindexBaseModels(baseModel?: string): string[] {
  return baseModel
    ? [baseModel]
    : [...new Set<string>([...nonCommercialBaseModels, ...sameLicenseBaseModels])];
}

async function queryLicenseRestrictedModelIds(baseModel?: string) {
  const baseModels = reindexBaseModels(baseModel);
  const rows = await dbRead.$queryRaw<{ modelId: number }[]>`
    SELECT DISTINCT "modelId"
    FROM "ModelVersion"
    WHERE "baseModel" IN (${Prisma.join(baseModels)})
  `;
  return rows.map((r) => Number(r.modelId));
}

export default WebhookEndpoint(async (req, res) => {
  const parsed = routeSchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  return res
    .status(200)
    .json(
      await queueModelsReindex(
        await queryLicenseRestrictedModelIds(parsed.data.baseModel),
        parsed.data
      )
    );
});
