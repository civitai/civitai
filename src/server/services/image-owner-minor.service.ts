import { Prisma } from '@prisma/client';
import {
  MINOR_REVIEW_QUEUE,
  minorRuledSql,
  OWNER_ACTOR,
  OWNER_MINOR_FLAG_ACTIVITY,
  OWNER_MINOR_REVIEW_ACTIVITY,
} from '@civitai/shared/minor-review-activity';
import { notWithheldTargetSql } from '@civitai/shared/retracted-media-tier';
import { NsfwLevel } from '~/server/common/enums';
import { hasBlockMarkerSql } from '~/server/common/image-visibility';
import { dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { evictHomeBlocksForImages } from '~/server/services/home-block-cache.service';
import { afterImagesFlagWritten } from '~/server/services/image.service';
import { bustCachesForPosts } from '~/server/services/post.service';
import { refreshProfilePicturesForImagesLazy } from '~/server/services/refresh-profile-pictures-lazy';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';
import { getUsageLimitDef } from '~/shared/constants/usage-limits';
import { isDefined } from '~/utils/type-guards';

// An image's owner may flag it as showing a minor, and may ask a moderator to review the flag.
// The owner can only tighten: nothing here clears `minor`.

export const MINOR_REVIEW_COOLDOWN_DAYS = 7;

export const MINOR_REVIEW_UNAVAILABLE =
  "This image can't be sent for review now. It may not be flagged, may already be waiting for a moderator, or was reviewed recently.";

export type OwnerMinorAction = 'flag' | 'requestReview';

/** Every owner action: their own scanned and rated image, not removed or blocked, not a song. A
 *  scan still to come would decide the image's review on its own signals, not this flag. */
const ownerImageSql = (imageId: number, userId: number) => Prisma.sql`
  "Image".id = ${imageId} AND "Image"."userId" = ${userId}
  AND "Image".ingestion = 'Scanned' AND "Image"."nsfwLevel" > 0
  AND NOT ${hasBlockMarkerSql('Image')} AND "Image".type <> 'audio'`;

/** No moderator ruling on the image's minor flag within the cooldown. */
const notRuledRecentlySql = Prisma.sql`NOT EXISTS (
    SELECT 1 FROM "ModActivity" ma
    WHERE ma."entityType" = 'image' AND ma."entityId" = "Image".id
      AND ${Prisma.raw(minorRuledSql('ma'))}
      AND ma."createdAt" > now() - ${Prisma.raw(`interval '${MINOR_REVIEW_COOLDOWN_DAYS} days'`)}
  )`;

/** The owner's ModActivity rows that sent an image to the minor queue in the last day, by request
 *  or by a flag that queued, stay under the review-request cap: one budget for both doors. A repeat
 *  request on the same image counts again.
 *  shortcut: two concurrent calls can each read the last free slot, so the cap can overshoot by the
 *  number of racing calls; the per-procedure rate limits bound that. */
const ownerQueueBudgetLeftSql = (userId: number) => Prisma.sql`(
    SELECT count(*) FROM "ModActivity" q
    WHERE q."userId" = ${userId} AND q.details->>'by' = ${OWNER_ACTOR} AND q.details->>'queued' = 'true'
      AND q.activity IN (${OWNER_MINOR_FLAG_ACTIVITY}, ${OWNER_MINOR_REVIEW_ACTIVITY})
      AND q."createdAt" > now() - interval '1 day'
  ) < ${getUsageLimitDef('images.minor-review-requests').base}`;

/** A review request also needs a flagged image that is in no review queue, is not on a child-safety
 *  path, and had no moderator ruling on the flag within the cooldown. Every failed condition gives
 *  the owner the same answer, so the refusal never says which one held. */
const requestableSql = (userId: number) => Prisma.sql`
  "Image".minor AND "Image"."needsReview" IS NULL
  AND ${Prisma.raw(notWithheldTargetSql({ csamReview: false }))}
  AND ${notRuledRecentlySql}
  AND ${ownerQueueBudgetLeftSql(userId)}`;

/**
 * The one decision for both owner actions: which rows the write may touch and what it sets.
 * A flag sets `minor` and, on an image rated above PG-13 that no queue holds, also sends it to the
 * minor review queue (the minor rule outranks the rating; a moderator rules on the pair). It never
 * replaces a `needsReview` another queue set, and within the cooldown after a moderator ruled on the
 * flag, or once the owner's daily queue budget is spent, it sets the flag without queueing. A
 * request only sends the image to that queue.
 */
export function ownerMinorWrite(action: OwnerMinorAction, userId: number) {
  if (action === 'flag')
    return {
      where: Prisma.sql`NOT "Image".minor`,
      set: Prisma.sql`minor = TRUE, "needsReview" = CASE
        WHEN "needsReview" IS NULL AND "nsfwLevel" > ${NsfwLevel.PG13}
          AND ${notRuledRecentlySql}
          AND ${ownerQueueBudgetLeftSql(userId)}
        THEN ${MINOR_REVIEW_QUEUE}
        ELSE "needsReview" END`,
      activity: OWNER_MINOR_FLAG_ACTIVITY,
    };
  return {
    where: requestableSql(userId),
    set: Prisma.sql`"needsReview" = ${MINOR_REVIEW_QUEUE}`,
    activity: OWNER_MINOR_REVIEW_ACTIVITY,
  };
}

type Written = { id: number; postId: number | null; queued: boolean };

async function applyOwnerMinor(action: OwnerMinorAction, imageId: number, userId: number) {
  const write = ownerMinorWrite(action, userId);
  // One statement so the ModActivity row cannot be missing.
  const [row] = await dbWrite.$queryRaw<Written[]>`
    WITH written AS (
      UPDATE "Image" SET ${write.set}, "updatedAt" = now()
      -- The row as it was: an image some other door already queued is not queued by the owner.
      FROM (SELECT "needsReview" AS "wasNeedsReview" FROM "Image" WHERE id = ${imageId}) before
      WHERE ${ownerImageSql(imageId, userId)} AND ${write.where}
      RETURNING id, "postId",
        before."wasNeedsReview" IS NULL AND "needsReview" = ${MINOR_REVIEW_QUEUE} AS queued
    ), logged AS (
      INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details)
      SELECT ${userId}, 'image', ${write.activity}, id,
        jsonb_build_object('by', ${OWNER_ACTOR}::text, 'queued', COALESCE(queued, FALSE))
      FROM written
      ON CONFLICT DO NOTHING
    )
    SELECT id, "postId", COALESCE(queued, FALSE) AS queued FROM written
  `;
  if (!row) return null;

  await afterOwnerMinorWrite([row]);
  return row;
}

/**
 * Every owner write restricts the image, queued or not (a minor flag on an R+ image hides it from
 * public reads), so it leaves the shared caches now, not when they expire. The flag is already
 * written: a failed effect is logged and never undoes it.
 */
async function afterOwnerMinorWrite(rows: Written[]) {
  const ids = rows.map((r) => r.id);
  const postIds = [...new Set(rows.map((r) => r.postId).filter(isDefined))];
  const results = await Promise.allSettled([
    afterImagesFlagWritten({ ids, flag: 'minor' }),
    postIds.length ? bustCachesForPosts(postIds) : undefined,
    refreshProfilePicturesForImagesLazy(ids),
    evictHomeBlocksForImages({ imageIds: ids }),
  ]);
  for (const result of results)
    if (result.status === 'rejected')
      logToAxiom({
        type: 'error',
        name: 'owner-minor-cache-bust',
        imageIds: ids,
        error: safeError(result.reason),
      });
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
    SELECT (${requestableSql(userId)}) AS "canRequest" FROM "Image" WHERE ${ownerImageSql(
    imageId,
    userId
  )}
  `;
  return { canRequest: row?.canRequest === true };
}
