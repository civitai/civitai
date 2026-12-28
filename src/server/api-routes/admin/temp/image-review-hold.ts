import { Prisma } from '@prisma/client';
import * as z from 'zod';
import {
  MINOR_REVIEW_QUEUE,
  minorClearedSql,
  minorKeptSql,
  SECOND_REVIEW_KEY,
  standingMinorClearSql,
} from '@civitai/shared/minor-review-activity';
import { notWithheldTargetSql } from '@civitai/shared/retracted-media-tier';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { hasBlockMarkerSql } from '~/server/common/image-visibility';
import { dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import {
  afterImagesFlagWritten,
  queueImageSearchIndexUpdate,
} from '~/server/services/image.service';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';

/**
 * Temporary: holds a list of images for moderator review, and releases them again.
 *
 *   POST /api/admin/temp/image-review-hold   (Authorization: Bearer $WEBHOOK_TOKEN)
 *   { "action": "hold", "ids": [1, 2], "dryRun": false }
 *   { "action": "release", "images": [<entries a hold returned>], "dryRun": false }
 *
 * A held image is marked for a second reviewer in the same transaction (`SECOND_REVIEW_KEY`, read by
 * the moderator app's queue), and a release takes the mark off.
 *
 * `dryRun` defaults to true and reports what a write would match. Every image not written is in
 * `skipped`. No ModActivity row is written: the site reads those as a moderator's rulings.
 */
const MAX_IMAGES = 50;

const imageId = z.number().int().positive();
const heldImage = z.object({
  id: imageId,
  nsfwLevel: z.number().int(),
  /** Epoch milliseconds of the hold's write. */
  heldAt: z.number().int().positive(),
});
export type HeldImage = z.infer<typeof heldImage>;

const schema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('hold'),
    ids: z.array(imageId).min(1).max(MAX_IMAGES),
    dryRun: z.boolean().default(true),
  }),
  z.object({
    action: z.literal('release'),
    images: z.array(heldImage).min(1).max(MAX_IMAGES),
    dryRun: z.boolean().default(true),
  }),
]);

const TARGET = '"Image"';
const heldAtSql = Prisma.sql`(extract(epoch FROM "Image"."updatedAt") * 1000)::float8`;

/** A public image nothing holds or blocks, and that no moderator has ruled on either way. */
const holdableSql = (ids: number[]) => Prisma.sql`
  "Image".id = ANY(${ids}::int[])
  AND "Image".ingestion = 'Scanned'::"ImageIngestionStatus"
  AND "Image"."needsReview" IS NULL
  AND NOT ${hasBlockMarkerSql('Image')}
  AND NOT ${Prisma.raw(standingMinorClearSql(`${TARGET}.id`))}
  AND NOT EXISTS (
    SELECT 1 FROM "ModActivity" k
    WHERE k."entityType" = 'image' AND k."entityId" = "Image".id AND ${Prisma.raw(
      minorKeptSql('k')
    )}
      AND NOT EXISTS (
        SELECT 1 FROM "ModActivity" c
        WHERE c."entityType" = 'image' AND c."entityId" = k."entityId"
          AND c."createdAt" > k."createdAt" AND ${Prisma.raw(minorClearedSql('c'))}
      )
  )`;

/**
 * The row is still as the hold wrote it: a later hold or edit moves `updatedAt`, and a re-rating by
 * tags, which can set the same review flag, moves only `nsfwLevel`. A later ModActivity row skips it
 * too, except one that only records a media view (it carries a credential or a review batch).
 */
const releasableSql = (images: HeldImage[]) => Prisma.sql`
  "Image".id = ANY(${images.map((i) => i.id)}::int[])
  AND EXISTS (
    SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(images)}::jsonb)
      AS s(id int, "nsfwLevel" int, "heldAt" float8)
    WHERE s.id = "Image".id AND s."nsfwLevel" = "Image"."nsfwLevel" AND s."heldAt" = ${heldAtSql}
  )
  AND "Image"."needsReview" = ${MINOR_REVIEW_QUEUE}
  AND "Image".ingestion = 'Scanned'::"ImageIngestionStatus"
  AND NOT ${hasBlockMarkerSql('Image')}
  AND NOT EXISTS (
    SELECT 1 FROM "ModActivity" a
    WHERE a."entityType" = 'image' AND a."entityId" = "Image".id
      AND a."createdAt" >= "Image"."updatedAt"
      AND a.credential IS NULL AND a."reviewBatchId" IS NULL
  )
  AND ${Prisma.raw(notWithheldTargetSql({ csamReview: false }))}`;

type WriteOptions = { dryRun: boolean; refresh?: typeof refreshImages };

/** Holds the images that qualify. The entries returned are what `releaseImages` takes. */
export async function holdImages(ids: number[], { dryRun, refresh = refreshImages }: WriteOptions) {
  const where = holdableSql(ids);
  if (dryRun) {
    const rows = await dbWrite.$queryRaw<{ id: number }[]>`
      SELECT "Image".id FROM "Image" WHERE ${where}`;
    return report(ids, rows, dryRun);
  }
  // Whole milliseconds: the release compares the stored value with the one returned here.
  const rows = await dbWrite.$transaction(async (tx) => {
    const held = await tx.$queryRaw<HeldImage[]>`
      UPDATE "Image"
      SET "needsReview" = ${MINOR_REVIEW_QUEUE}, "updatedAt" = date_trunc('milliseconds', now())
      WHERE ${where}
      RETURNING "Image".id, "Image"."nsfwLevel", ${heldAtSql} AS "heldAt"`;
    if (held.length)
      await tx.$executeRaw`
        INSERT INTO "KeyValue" (key, value)
        SELECT ${SECOND_REVIEW_KEY}, jsonb_object_agg(id::text, true)
        FROM unnest(${held.map((i) => i.id)}::int[]) id
        ON CONFLICT (key) DO UPDATE SET value = "KeyValue".value || EXCLUDED.value`;
    return held;
  });
  return afterWrite('hold', report(ids, rows, dryRun), refresh);
}

/** Releases the images whose hold is still the one `holdImages` wrote. */
export async function releaseImages(
  images: HeldImage[],
  { dryRun, refresh = refreshImages }: WriteOptions
) {
  const ids = images.map((i) => i.id);
  const where = releasableSql(images);
  const rows = dryRun
    ? await dbWrite.$queryRaw<{ id: number }[]>`
        SELECT "Image".id FROM "Image" WHERE ${where}`
    : await dbWrite.$transaction(async (tx) => {
        const released = await tx.$queryRaw<{ id: number }[]>`
          UPDATE "Image" SET "needsReview" = NULL, "updatedAt" = now()
          WHERE ${where}
          RETURNING "Image".id`;
        if (released.length)
          await tx.$executeRaw`
            UPDATE "KeyValue" SET value = value - ${released.map((i) => String(i.id))}::text[]
            WHERE key = ${SECOND_REVIEW_KEY}`;
        return released;
      });
  const result = report(ids, rows, dryRun);
  return dryRun ? result : afterWrite('release', result, refresh);
}

function report<T extends { id: number }>(ids: number[], rows: T[], dryRun: boolean) {
  const matched = new Set(rows.map((r) => r.id));
  return { dryRun, images: rows, skipped: [...new Set(ids)].filter((id) => !matched.has(id)) };
}

async function afterWrite<T extends { images: { id: number }[]; skipped: number[] }>(
  action: 'hold' | 'release',
  result: T,
  refresh: typeof refreshImages
) {
  // First, so an answer the caller never gets still leaves the list a release needs.
  logToAxiom({
    name: 'image-review-hold',
    type: 'info',
    payload: { action, images: result.images, skipped: result.skipped },
  });
  if (result.images.length) await refresh(result.images.map((i) => i.id));
  return result;
}

/**
 * The refreshes a minor flag write needs are the ones a change of hold needs: the image, post,
 * profile picture and home block caches, and the documents showing the image. The second call adds the
 * songs search. The image's own search entry follows its database row.
 */
async function refreshImages(ids: number[]) {
  await afterImagesFlagWritten({ ids, flag: 'minor' });
  await queueImageSearchIndexUpdate({ ids, action: SearchIndexUpdateQueueAction.Update }).catch(
    (error: Error) =>
      logToAxiom({
        name: 'image-review-hold',
        type: 'error',
        imageIds: ids,
        error: safeError(error),
      })
  );
}

export default WebhookEndpoint(async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  // A list or token in the address would end up in access logs.
  if (req.url?.includes('?')) return res.status(400).json({ error: 'No query string' });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const input = parsed.data;
  const result =
    input.action === 'hold'
      ? await holdImages(input.ids, { dryRun: input.dryRun })
      : await releaseImages(input.images, { dryRun: input.dryRun });
  return res.status(200).json(result);
});
