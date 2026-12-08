import { Prisma } from '@prisma/client';
import { chunk, countBy, groupBy } from 'lodash-es';
import * as z from 'zod';
import {
  liveMinorTagOnClearedImageSql,
  minorKeptSql,
  minorQueueAcceptUnflaggedSql,
  minorReleasedSql,
} from '@civitai/shared/minor-review-activity';
import { notWithheldImageSql } from '@civitai/shared/retracted-media-tier';
import { dataProcessor } from '~/server/db/db-helpers';
import { constants } from '~/server/common/constants';
import { dbWrite } from '~/server/db/client';
import { disableMinorTagsAfterRuling } from '~/server/services/tagsOnImageNew.service';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import { booleanString } from '~/utils/zod-helpers';

/**
 * Disables the live minor-related tags on images a moderator ruled not a minor before that ruling
 * did so itself. Re-runnable: it selects live tags only, so a second run writes nothing. The dry
 * run reports images and tags per kind of ruling.
 * A write run needs a `limit`. Its rows are the system user's, naming the ruling moderator in
 * `rulingModeratorId`.
 *   /api/admin/temp/backfill-minor-ruling-tags?token=$WEBHOOK_TOKEN&dryRun=false&limit=100
 */
const schema = z.object({
  dryRun: booleanString().default(true),
  /** At most this many images are written in the run. */
  limit: z.coerce.number().int().min(1).optional(),
  concurrency: z.coerce.number().min(1).max(10).default(1),
  batchSize: z.coerce.number().min(1).default(100000),
  start: z.coerce.number().min(0).default(0),
  end: z.coerce.number().min(0).optional(),
});

/** A moderator's ruling that the image does not show a minor, through any door. */
const rulingSql = (alias: string) =>
  Prisma.raw(`(${minorReleasedSql(alias)} OR ${minorQueueAcceptUnflaggedSql(alias)})`);

type Target = { id: number; moderatorId: number; ruling: string; tagIds: number[] };

export default WebhookEndpoint(async (req, res) => {
  const params = schema.parse(req.query);
  if (!params.dryRun && params.limit === undefined)
    return res.status(400).json({ ok: false, error: 'A write run needs a limit' });
  const targets: Target[] = [];

  await dataProcessor({
    params,
    runContext: res,
    rangeFetcher: async () => {
      // Unfiltered by ruling: no index covers activity, so filtering here would scan all of
      // ModActivity; (entityType, entityId) answers MIN/MAX alone.
      const [range] = await dbWrite.$queryRaw<{ start: number | null; end: number | null }[]>`
        SELECT MIN(ma."entityId") AS start, MAX(ma."entityId") AS end
        FROM "ModActivity" ma
        WHERE ma."entityType" = 'image'
      `;
      return { start: range?.start ?? 0, end: range?.end ?? 0 };
    },
    processor: async ({ start, end }) => {
      // dataProcessor has no early stop: once the limit is met, skip the rest of the range.
      if (params.limit !== undefined && targets.length >= params.limit) return;
      // The newest ruling with no moderator's kept ruling after it, on an image unflagged now.
      const rows = await dbWrite.$queryRaw<Target[]>`
        SELECT DISTINCT ON (i.id) i.id, ma."userId" AS "moderatorId", ma.activity AS ruling,
          ARRAY(
            SELECT t."tagId" FROM "TagsOnImageDetails" t
            WHERE t."imageId" = i.id AND ${Prisma.raw(liveMinorTagOnClearedImageSql('t', 'i'))}
          ) AS "tagIds"
        FROM "ModActivity" ma
        JOIN "Image" i ON i.id = ma."entityId"
        WHERE ma."entityType" = 'image'
          AND ma."entityId" BETWEEN ${start} AND ${end}
          AND ${rulingSql('ma')}
          AND ${Prisma.raw(notWithheldImageSql('i."id"', { csamReview: false }))}
          AND EXISTS (
            SELECT 1 FROM "TagsOnImageDetails" t
            WHERE t."imageId" = i.id AND ${Prisma.raw(liveMinorTagOnClearedImageSql('t', 'i'))}
          )
          AND NOT EXISTS (
            SELECT 1 FROM "ModActivity" k
            WHERE k."entityType" = 'image' AND k."entityId" = i.id
              AND k."createdAt" > ma."createdAt" AND ${Prisma.raw(minorKeptSql('k'))}
          )
        ORDER BY i.id, ma."createdAt" DESC
      `;
      const room = params.limit === undefined ? rows.length : params.limit - targets.length;
      const batch = rows.slice(0, Math.max(room, 0));
      targets.push(...batch);
      if (params.dryRun) return;
      // Chunked: the audit insert binds four parameters per image, and Postgres allows 65535.
      for (const [moderatorId, images] of Object.entries(groupBy(batch, 'moderatorId')))
        for (const imageChunk of chunk(images, 1000))
          await disableMinorTagsAfterRuling({
            imageIds: imageChunk.map((image) => image.id),
            moderatorId: constants.system.user.id,
            rulingModeratorId: Number(moderatorId),
            kind: 'backfill',
          });
    },
  });

  const byRuling = Object.fromEntries(
    Object.entries(groupBy(targets, 'ruling')).map(([ruling, images]) => [
      ruling,
      { images: images.length, tags: countBy(images.flatMap((image) => image.tagIds)) },
    ])
  );
  return res
    .status(200)
    .json({ ok: true, dryRun: params.dryRun, images: targets.length, byRuling });
});
