import { Prisma } from '@prisma/client';
import * as z from 'zod';
import {
  liveMinorTagOnClearedImageSql,
  minorKeptSql,
  minorReleasedSql,
} from '@civitai/shared/minor-review-activity';
import { dataProcessor } from '~/server/db/db-helpers';
import { dbWrite } from '~/server/db/client';
import { disableMinorTagsAfterRuling } from '~/server/services/tagsOnImageNew.service';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import { booleanString } from '~/utils/zod-helpers';

/**
 * Disables the live minor-related tags on images a moderator ruled not a minor before that ruling
 * did so itself. Re-runnable: it selects live tags only, so a second run writes nothing.
 *   /api/admin/temp/backfill-minor-ruling-tags?token=$WEBHOOK_TOKEN&dryRun=false
 */
const schema = z.object({
  dryRun: booleanString().default(true),
  concurrency: z.coerce.number().min(1).max(10).default(1),
  batchSize: z.coerce.number().min(1).default(100000),
  start: z.coerce.number().min(0).default(0),
  end: z.coerce.number().min(0).optional(),
});

export default WebhookEndpoint(async (req, res) => {
  const params = schema.parse(req.query);
  const imageIds: number[] = [];

  await dataProcessor({
    params,
    runContext: res,
    rangeFetcher: async () => {
      const [range] = await dbWrite.$queryRaw<{ start: number | null; end: number | null }[]>`
        SELECT MIN(ma."entityId") AS start, MAX(ma."entityId") AS end
        FROM "ModActivity" ma
        WHERE ma."entityType" = 'image' AND ${Prisma.raw(minorReleasedSql('ma'))}
      `;
      return { start: range?.start ?? 0, end: range?.end ?? 0 };
    },
    processor: async ({ start, end }) => {
      // The image's current flag is false, so a moderator who flagged it again since is already
      // excluded; a kept ruling after the release only guards against a flag cleared some other way.
      const rows = await dbWrite.$queryRaw<{ id: number }[]>`
        SELECT DISTINCT i.id
        FROM "ModActivity" ma
        JOIN "Image" i ON i.id = ma."entityId"
        JOIN "TagsOnImageNew" t ON t."imageId" = i.id
        WHERE ma."entityType" = 'image'
          AND ma."entityId" BETWEEN ${start} AND ${end}
          AND ${Prisma.raw(minorReleasedSql('ma'))}
          AND ${Prisma.raw(liveMinorTagOnClearedImageSql('t', 'i'))}
          AND NOT EXISTS (
            SELECT 1 FROM "ModActivity" k
            WHERE k."entityType" = 'image' AND k."entityId" = i.id
              AND k."createdAt" > ma."createdAt" AND ${Prisma.raw(minorKeptSql('k'))}
          )
      `;
      const ids = rows.map((row) => row.id);
      imageIds.push(...ids);
      if (!params.dryRun) await disableMinorTagsAfterRuling({ imageIds: ids, csamReview: false });
    },
  });

  return res.status(200).json({ ok: true, dryRun: params.dryRun, images: imageIds.length });
});
