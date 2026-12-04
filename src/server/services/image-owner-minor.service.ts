import { Prisma } from '@prisma/client';
import {
  MINOR_REVIEW_QUEUE,
  minorRuledSql,
  OWNER_ACTOR,
  OWNER_MINOR_FLAG_ACTIVITY,
  OWNER_MINOR_REVIEW_ACTIVITY,
} from '@civitai/shared/minor-review-activity';
import { NsfwLevel } from '~/server/common/enums';
import { hasBlockMarkerSql } from '~/server/common/image-visibility';
import { dbWrite } from '~/server/db/client';
import { afterImagesFlagWritten } from '~/server/services/image.service';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';
import { getUsageLimitDef } from '~/shared/constants/usage-limits';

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

/** Owner's queued flags and review requests in the last day share one budget (the review-request
 *  cap). Read under applyOwnerMinor's lock. */
const ownerQueueBudgetLeftSql = (userId: number) => Prisma.sql`(
    SELECT count(*) FROM "ModActivity" q
    WHERE q."userId" = ${userId} AND q.details->>'by' = ${OWNER_ACTOR} AND q.details->>'queued' = 'true'
      AND q.activity IN (${OWNER_MINOR_FLAG_ACTIVITY}, ${OWNER_MINOR_REVIEW_ACTIVITY})
      AND q."createdAt" > now() - interval '1 day'
  ) < ${getUsageLimitDef('images.minor-review-requests').base}`;

/** A review request also needs a flagged image that is in no review queue, had no moderator ruling
 *  on the flag within the cooldown, and an owner with daily queue budget left. Every failed
 *  condition gives the owner the same answer, so the refusal never says which one held. */
const requestableSql = (userId: number) => Prisma.sql`
  "Image".minor AND "Image"."needsReview" IS NULL
  AND ${notRuledRecentlySql}
  AND ${ownerQueueBudgetLeftSql(userId)}`;

/**
 * The minor rule outranks the rating, so a flag on a >PG-13 image queues it unless another queue
 * holds it, a moderator ruled within the cooldown, or the daily budget is spent.
 */
export function ownerMinorWrite(action: OwnerMinorAction, userId: number) {
  if (action === 'flag')
    return {
      where: Prisma.sql`NOT "Image".minor`,
      queues: Prisma.sql`"Image"."needsReview" IS NULL AND "Image"."nsfwLevel" > ${NsfwLevel.PG13}
        AND ${notRuledRecentlySql} AND ${ownerQueueBudgetLeftSql(userId)}`,
      set: Prisma.sql`minor = TRUE, "needsReview" = CASE
        WHEN before.queues AND "needsReview" IS NULL THEN ${MINOR_REVIEW_QUEUE} ELSE "needsReview" END`,
      activity: OWNER_MINOR_FLAG_ACTIVITY,
    };
  return {
    where: requestableSql(userId),
    queues: Prisma.sql`TRUE`,
    set: Prisma.sql`"needsReview" = ${MINOR_REVIEW_QUEUE}`,
    activity: OWNER_MINOR_REVIEW_ACTIVITY,
  };
}

/** Advisory lock class for an owner's minor-queue budget: concurrent writes by one owner take
 *  turns, so each reads the budget the last one left. */
const OWNER_MINOR_BUDGET_LOCK_CLASS = 0x4f4d0001;

type Written = { id: number; queued: boolean };

async function applyOwnerMinor(action: OwnerMinorAction, imageId: number, userId: number) {
  const write = ownerMinorWrite(action, userId);
  const [row] = await dbWrite.$transaction(async (tx) => {
    // The budget read below runs after this, in its own statement, so it sees the last write's row.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${OWNER_MINOR_BUDGET_LOCK_CLASS}::int, ${userId}::int)`;
    // One statement so the ModActivity row cannot be missing.
    return tx.$queryRaw<Written[]>`
    WITH written AS (
      UPDATE "Image" SET ${write.set}, "updatedAt" = now()
      FROM (SELECT ${write.queues} AS queues FROM "Image" WHERE id = ${imageId}) before
      WHERE ${ownerImageSql(imageId, userId)} AND ${write.where}
      RETURNING id, before.queues AND "needsReview" = ${MINOR_REVIEW_QUEUE} AS queued
    ), logged AS (
      -- Stamped after the lock wait, not at transaction start: a ruling written while this waited
      -- must read as older than the owner's row, not newer.
      INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details, "createdAt")
      SELECT ${userId}, 'image', ${write.activity}, id,
        jsonb_build_object('by', ${OWNER_ACTOR}::text, 'queued', COALESCE(queued, FALSE)),
        clock_timestamp()
      FROM written
      ON CONFLICT DO NOTHING
    )
    SELECT id, COALESCE(queued, FALSE) AS queued FROM written
  `;
  });
  if (!row) return null;

  await afterImagesFlagWritten({ ids: [row.id], flag: 'minor' });
  return row;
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
