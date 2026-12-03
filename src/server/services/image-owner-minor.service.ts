import { Prisma } from '@prisma/client';
import { notWithheldTargetSql } from '@civitai/shared/retracted-media-tier';
import { NsfwLevel } from '~/server/common/enums';
import { hasBlockMarkerSql } from '~/server/common/image-visibility';
import { dbWrite } from '~/server/db/client';
import { evictHomeBlocksForImages } from '~/server/services/home-block-cache.service';
import { afterImagesFlagWritten } from '~/server/services/image.service';
import { bustCachesForPosts } from '~/server/services/post.service';
import { refreshProfilePicturesForImagesLazy } from '~/server/services/refresh-profile-pictures-lazy';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';
import { isDefined } from '~/utils/type-guards';

// An image's owner may flag it as showing a minor, and may ask a moderator to review the flag
// (hub:request:2026-12-03-210003-f2e708d4). The owner can only tighten: nothing here clears `minor`.

export const OWNER_MINOR_FLAG_ACTIVITY = 'minor:true';
export const OWNER_MINOR_REVIEW_ACTIVITY = 'requestMinorReview';
/** Logged by the Mod Studio minor queue when a moderator accepts and keeps, or clears, the flag. */
const MINOR_KEPT_ACTIVITY = 'minorQueueAccept';
const MINOR_CLEARED_ACTIVITY = 'clearMinor';
export const MINOR_REVIEW_COOLDOWN_DAYS = 7;

export const MINOR_REVIEW_UNAVAILABLE =
  "This image can't be sent for review now. It may not be flagged, may already be waiting for a moderator, or was reviewed recently.";

export type OwnerMinorAction = 'flag' | 'requestReview';

const MINOR_QUEUE = 'minor';

/** Every owner action: their own scanned and rated image, not removed or blocked, not a song. A
 *  scan still to come would decide the image's review on its own signals, not this flag. */
const ownerImageSql = (imageId: number, userId: number) => Prisma.sql`
  "Image".id = ${imageId} AND "Image"."userId" = ${userId}
  AND "Image".ingestion = 'Scanned' AND "Image"."nsfwLevel" > 0
  AND NOT ${hasBlockMarkerSql('Image')} AND "Image".type <> 'audio'`;

/** No moderator ruling of these kinds on the image within the cooldown. */
const notRuledRecentlySql = (activities: string[]) => Prisma.sql`NOT EXISTS (
    SELECT 1 FROM "ModActivity" ma
    WHERE ma."entityType" = 'image' AND ma."entityId" = "Image".id
      AND ma.activity IN (${Prisma.join(activities)})
      AND ma."createdAt" > now() - ${Prisma.raw(`interval '${MINOR_REVIEW_COOLDOWN_DAYS} days'`)}
  )`;

/** A review request also needs a flagged image that is in no review queue, is not on a child-safety
 *  path, and was not kept by a moderator within the cooldown. */
const requestableSql = Prisma.sql`
  "Image".minor AND "Image"."needsReview" IS NULL
  AND ${Prisma.raw(notWithheldTargetSql({ csamReview: false }))}
  AND ${notRuledRecentlySql([MINOR_KEPT_ACTIVITY])}`;

/**
 * The one decision for both owner actions: which rows the write may touch and what it sets.
 * A flag sets `minor` and, on an image rated above PG-13 that no queue holds, also sends it to the
 * minor review queue (the minor rule outranks the rating; a moderator rules on the pair). It never
 * replaces a `needsReview` another queue set, and within the cooldown after a moderator ruled on the
 * flag it sets the flag without queueing again. A request only sends the image to that queue.
 */
export function ownerMinorWrite(action: OwnerMinorAction) {
  if (action === 'flag')
    return {
      where: Prisma.sql`NOT "Image".minor`,
      set: Prisma.sql`minor = TRUE, "needsReview" = CASE
        WHEN "needsReview" IS NULL AND "nsfwLevel" > ${NsfwLevel.PG13}
          AND ${notRuledRecentlySql([MINOR_KEPT_ACTIVITY, MINOR_CLEARED_ACTIVITY])}
        THEN ${MINOR_QUEUE}
        ELSE "needsReview" END`,
      activity: OWNER_MINOR_FLAG_ACTIVITY,
    };
  return {
    where: requestableSql,
    set: Prisma.sql`"needsReview" = ${MINOR_QUEUE}`,
    activity: OWNER_MINOR_REVIEW_ACTIVITY,
  };
}

type Written = { id: number; postId: number | null; queued: boolean };

async function applyOwnerMinor(action: OwnerMinorAction, imageId: number, userId: number) {
  const write = ownerMinorWrite(action);
  // The log row is written by the same statement, so a change never lands without its actor.
  const [row] = await dbWrite.$queryRaw<Written[]>`
    WITH written AS (
      UPDATE "Image" SET ${write.set}, "updatedAt" = now()
      WHERE ${ownerImageSql(imageId, userId)} AND ${write.where}
      RETURNING id, "postId", "needsReview" = ${MINOR_QUEUE} AS queued
    ), logged AS (
      INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details)
      SELECT ${userId}, 'image', ${write.activity}, id, jsonb_build_object('by', 'owner')
      FROM written
    )
    SELECT id, "postId", COALESCE(queued, FALSE) AS queued FROM written
  `;
  if (!row) return null;

  if (row.queued) await afterImagesQueuedForReview([row]);
  else await afterImagesFlagWritten({ ids: [row.id], flag: 'minor' });
  return row;
}

/** A queued image leaves public reads now, not when the caches expire. Includes the flag's own effects. */
async function afterImagesQueuedForReview(rows: Written[]) {
  const ids = rows.map((r) => r.id);
  const postIds = [...new Set(rows.map((r) => r.postId).filter(isDefined))];
  await Promise.all([
    afterImagesFlagWritten({ ids, flag: 'minor' }),
    postIds.length ? bustCachesForPosts(postIds) : undefined,
    refreshProfilePicturesForImagesLazy(ids),
    evictHomeBlocksForImages({ imageIds: ids }),
  ]);
}

/** Flags the caller's own image as showing a minor. Already flagged is a no-op. */
export async function ownerFlagImageMinor({
  imageId,
  userId,
}: {
  imageId: number;
  userId: number;
}) {
  const written = await applyOwnerMinor('flag', imageId, userId);
  if (written) return { flagged: true, queued: written.queued };

  const [image] = await dbWrite.$queryRaw<{ minor: boolean }[]>`
    SELECT minor FROM "Image" WHERE ${ownerImageSql(imageId, userId)}
  `;
  if (!image?.minor) throw throwNotFoundError();
  return { flagged: false, queued: false };
}

/** Sends the caller's own minor-flagged image to the moderator minor queue. The flag stays on. */
export async function requestImageMinorReview({
  imageId,
  userId,
}: {
  imageId: number;
  userId: number;
}) {
  const written = await applyOwnerMinor('requestReview', imageId, userId);
  if (!written) throw throwBadRequestError(MINOR_REVIEW_UNAVAILABLE);
  return { requested: true };
}

/** Whether the owner may request a review now. Read errors propagate, so a caller shows no button. */
export async function getOwnerMinorReviewState({
  imageId,
  userId,
}: {
  imageId: number;
  userId: number;
}) {
  const [row] = await dbWrite.$queryRaw<{ canRequest: boolean }[]>`
    SELECT (${requestableSql}) AS "canRequest" FROM "Image" WHERE ${ownerImageSql(imageId, userId)}
  `;
  return { canRequest: row?.canRequest === true };
}
