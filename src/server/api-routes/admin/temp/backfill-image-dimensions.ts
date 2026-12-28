import * as z from 'zod';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dataProcessor } from '~/server/db/db-helpers';
import { pgDbRead } from '~/server/db/pgDb';
import { probeImageDimensions } from '~/server/services/image-dimensions';
import { fillImageDimensions, queueImageSearchIndexUpdate } from '~/server/services/image.service';
import { imageMetadataCache } from '~/server/redis/caches';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import { booleanString } from '~/utils/zod-helpers';

/**
 * Fills width/height (and blurhash and MIME type where missing) onto `type = 'image'` rows created
 * on or after `after` (default 2026-01-01) without them, using `fillImageDimensions`. Only bare
 * upload keys are selected.
 *
 * Dry-run by default: reads every candidate's bytes, reports what it could measure, writes
 * nothing. Trigger:
 *   /api/admin/temp/backfill-image-dimensions?token=$WEBHOOK_TOKEN               (dry run)
 *   /api/admin/temp/backfill-image-dimensions?token=$WEBHOOK_TOKEN&dryRun=false  (write)
 * Narrow with `userId` or `after`. Passing `end` switches to the id range `start`..`end` (`start`
 * defaults to 0) and ignores `after`; `start` alone has no effect.
 */
const schema = z.object({
  dryRun: booleanString().default(true),
  concurrency: z.coerce.number().min(1).max(10).default(5),
  batchSize: z.coerce.number().min(1).default(10000),
  start: z.coerce.number().min(0).default(0),
  end: z.coerce.number().min(0).optional(),
  after: z.coerce.date().default(new Date('2026-01-01')),
  userId: z.coerce.number().optional(),
});

const UPLOAD_KEY_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const MAX_REPORTED_FAILURES = 50;

export default WebhookEndpoint(async (req, res) => {
  const params = schema.parse(req.query);
  const counts = { candidates: 0, filled: 0, notFilled: 0 };
  const notFilled: number[] = [];

  await dataProcessor({
    params,
    runContext: res,
    rangeFetcher: async () => (await getIdRange(params.after)) ?? { start: 0, end: 0 },
    processor: async ({ start, end, cancelFns }) => {
      const query = await selectCandidates(start, end, params.userId);
      cancelFns.push(query.cancel);
      const rows = await query.result();
      if (!rows.length) return;
      counts.candidates += rows.length;

      const filledIds: number[] = [];
      await limitConcurrency(
        rows.map(({ id, url }) => async () => {
          // One row failing must not reject the batch: its filled rows still need the bust below.
          const result = await (params.dryRun
            ? probeImageDimensions(url)
            : fillImageDimensions({ id, url, reindex: false })
          ).catch(() => null);
          if (result) {
            counts.filled++;
            filledIds.push(id);
          } else {
            counts.notFilled++;
            if (notFilled.length < MAX_REPORTED_FAILURES) notFilled.push(id);
          }
        }),
        params.concurrency
      );
      if (filledIds.length && !params.dryRun) {
        await imageMetadataCache.bust(filledIds);
        await queueImageSearchIndexUpdate({
          ids: filledIds,
          action: SearchIndexUpdateQueueAction.Update,
        });
      }
      console.log(`backfill-image-dimensions: range ${start}-${end}, ${rows.length} rows`);
    },
  });

  res.status(200).json({ finished: true, dryRun: params.dryRun, ...counts, notFilled });
});

function selectCandidates(start: number, end: number, userId?: number) {
  return pgDbRead.cancellableQuery<{ id: number; url: string }>(
    `
    SELECT id, url
    FROM "Image"
    WHERE id >= $1 AND id <= $2
      AND type = 'image'
      AND (width IS NULL OR height IS NULL)
      AND url ~* $3
      AND ($4::int IS NULL OR "userId" = $4)
  `,
    [start, end, UPLOAD_KEY_PATTERN, userId ?? null]
  );
}

async function getIdRange(after: Date) {
  const [startRow] = await (
    await pgDbRead.cancellableQuery<{ id: number }>(
      `SELECT id FROM "Image" WHERE "createdAt" >= $1 ORDER BY "createdAt" ASC LIMIT 1`,
      [after]
    )
  ).result();
  const [endRow] = await (
    await pgDbRead.cancellableQuery<{ id: number }>(`SELECT MAX(id) AS id FROM "Image"`)
  ).result();
  if (!startRow || !endRow?.id) return null;
  return { start: startRow.id, end: endRow.id };
}
