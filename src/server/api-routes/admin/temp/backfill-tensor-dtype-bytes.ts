import * as z from 'zod';
import { batchProcessor } from '~/server/db/db-helpers';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { logToAxiom, safeError } from '~/server/logging/client';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import { outboundFetch } from '~/server/utils/fetch-timeout';
import { resolveDownloadUrl } from '~/utils/delivery-worker';
import { withRetries } from '~/utils/errorHandling';
import {
  CHECKPOINT_WEIGHT_FILE_TYPES,
  inferTensorMetadataFormat,
  parseModelTensorMetadata,
  type ModelTensorFormat,
} from '~/utils/model-tensor-metadata';

/**
 * Fills "ModelFile"."tensorDtypeBytes" for checkpoint weight files scanned before the scan reported it, by
 * range-reading each file's header. Re-runnable: only files still without a value are read.
 *   /api/admin/temp/backfill-tensor-dtype-bytes?token=$WEBHOOK_TOKEN
 */
const schema = z.object({
  concurrency: z.coerce.number().min(1).max(10).default(5),
  batchSize: z.coerce.number().min(1).max(500).default(20),
  start: z.coerce.number().min(0).default(0),
  end: z.coerce.number().min(0).optional(),
});

const READ_TIMEOUT_MS = 45 * 1000;

type WeightFile = { id: number; url: string; sizeKB: number };

async function readDtypeBytes(file: WeightFile, format: ModelTensorFormat) {
  const { url } = await resolveDownloadUrl(file.id, file.url, undefined, {
    caller: 'other',
    actor: 'internal',
  });
  const { dtypeCounts } = await parseModelTensorMetadata({
    url,
    format,
    fileSizeBytes: file.sizeKB * 1024,
    estimateVram: false,
    fetchImpl: (input, init) => outboundFetch(input, { ...init, timeoutMs: READ_TIMEOUT_MS }),
  });
  return Object.fromEntries(dtypeCounts.map(({ dtype, bytes }) => [dtype, bytes]));
}

export default WebhookEndpoint(async (req, res) => {
  const params = schema.parse(req.query);
  let recorded = 0;
  let failed = 0;

  await batchProcessor({
    params,
    runContext: res,
    batchFetcher: async () => {
      const files = await kyselyRead
        .selectFrom('ModelFile as mf')
        .innerJoin('ModelVersion as mv', 'mv.id', 'mf.modelVersionId')
        .innerJoin('Model as m', 'm.id', 'mv.modelId')
        .select('mf.id')
        .where('m.type', '=', 'Checkpoint')
        .where('mf.type', 'in', [...CHECKPOINT_WEIGHT_FILE_TYPES])
        .where('mf.tensorDtypeBytes', 'is', null)
        .orderBy('mf.id', 'desc')
        .execute();
      return files.map((file) => file.id);
    },
    processor: async ({ batch }) => {
      const files = await kyselyRead
        .selectFrom('ModelFile')
        .select(['id', 'url', 'name', 'sizeKB', 'metadata'])
        .where('id', 'in', batch)
        .execute();

      for (const file of files) {
        const format = inferTensorMetadataFormat({
          name: file.name,
          metadata: file.metadata as BasicFileMetadata | null,
        });
        if (!format) continue;

        try {
          const dtypeBytes = await withRetries(() => readDtypeBytes(file, format), 1, 1000);
          await kyselyWrite
            .updateTable('ModelFile')
            .set({ tensorDtypeBytes: JSON.stringify(dtypeBytes) })
            .where('id', '=', file.id)
            .execute();
          recorded++;
        } catch (error) {
          failed++;
          logToAxiom({
            type: 'warning',
            name: 'backfill-tensor-dtype-bytes',
            message: 'Could not record tensor dtypes',
            fileId: file.id,
            error: safeError(error),
          });
        }
      }
    },
  });

  return res.status(200).json({ ok: true, recorded, failed });
});
