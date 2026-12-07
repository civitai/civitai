import type { Prisma } from '@prisma/client';
import * as z from 'zod';
import { maxImageFileSize } from '~/server/common/constants';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { pgDbRead } from '~/server/db/pgDb';
import { queueImageSearchIndexUpdate } from '~/server/services/image.service';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import { computeImageBlurhash, type ImageBlurhash } from '~/server/utils/image-blurhash';
import { probeStoredImageWithBytes } from '~/server/utils/stored-image-probe';
import { booleanString } from '~/utils/zod-helpers';

/**
 * Backfill the blurhash placeholder onto creator announcement covers minted before
 * `resolveCoverImageId` computed it.
 *
 * Covers uploaded from Creator Studio or the public API arrive as a bare key with no hash, so
 * their rows got no `Image.hash` — and a cover the viewer's browsing settings blur drew as an
 * empty box instead of the blurred placeholder. This reads each such row's stored object back and
 * writes what `resolveCoverImageId` now writes, from the same helper (`computeImageBlurhash`).
 *
 * Population: `type = 'image'` rows that are some announcement's `coverId` and have no `hash`.
 * A few hundred rows, so one pass with no id ranges.
 *
 * Idempotent: a row with a `hash` is never selected again. `metadata` is merged (stored keys
 * kept), and the `width`/`height` columns are filled only when either one is missing.
 *
 * Dry-run by default: reads and computes everything, writes nothing, and returns what it would
 * write. Trigger:
 *   /api/admin/temp/backfill-announcement-cover-blurhash?token=$WEBHOOK_TOKEN               (dry run)
 *   /api/admin/temp/backfill-announcement-cover-blurhash?token=$WEBHOOK_TOKEN&dryRun=false  (write)
 */
const schema = z.object({
  dryRun: booleanString().default(true),
  concurrency: z.coerce.number().min(1).max(10).default(5),
});

type CandidateRow = {
  id: number;
  url: string;
  width: number | null;
  height: number | null;
  metadata: Prisma.JsonObject;
};

type Outcome =
  | { id: number; status: 'updated' | 'would-update'; blur: ImageBlurhash }
  | { id: number; status: 'failed'; reason: string };

export default WebhookEndpoint(async (req, res) => {
  const params = schema.parse(req.query);

  const rows = await (
    await pgDbRead.cancellableQuery<CandidateRow>(`
      SELECT i.id, i.url, i.width, i.height, COALESCE(i.metadata, '{}'::jsonb) AS metadata
      FROM "Image" i
      WHERE i.id IN (SELECT DISTINCT "coverId" FROM "Announcement" WHERE "coverId" IS NOT NULL)
        AND i.type = 'image'
        AND i.hash IS NULL
    `)
  ).result();

  const outcomes: Outcome[] = [];
  await limitConcurrency(
    rows.map((image) => async () => {
      outcomes.push(await backfillOne(image, params.dryRun));
    }),
    params.concurrency
  );

  const updatedIds = outcomes.flatMap((o) => (o.status === 'updated' ? [o.id] : []));
  if (updatedIds.length) {
    await queueImageSearchIndexUpdate({
      ids: updatedIds,
      action: SearchIndexUpdateQueueAction.Update,
    });
  }

  const count = (status: Outcome['status']) => outcomes.filter((o) => o.status === status).length;
  res.status(200).json({
    finished: true,
    dryRun: params.dryRun,
    candidates: outcomes.length,
    updated: count('updated'),
    wouldUpdate: count('would-update'),
    failed: count('failed'),
    outcomes,
  });
});

async function backfillOne(image: CandidateRow, dryRun: boolean): Promise<Outcome> {
  let blur: ImageBlurhash;
  try {
    const { bytes } = await probeStoredImageWithBytes(image.url, { maxBytes: maxImageFileSize });
    blur = await computeImageBlurhash(bytes);
  } catch (err) {
    return { id: image.id, status: 'failed', reason: (err as Error).message };
  }
  if (dryRun) return { id: image.id, status: 'would-update', blur };

  const fillDims = image.width == null || image.height == null;
  // Merges onto the metadata read by the SELECT; these rows are already scanned, so nothing else
  // is expected to write their metadata in the moments between the two.
  await dbWrite.image.update({
    where: { id: image.id },
    data: {
      hash: blur.hash,
      width: fillDims ? blur.width : image.width,
      height: fillDims ? blur.height : image.height,
      metadata: { ...image.metadata, hash: blur.hash, width: blur.width, height: blur.height },
    },
  });
  return { id: image.id, status: 'updated', blur };
}
