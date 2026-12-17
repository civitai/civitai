import { Prisma } from '@prisma/client';
import {
  MINOR_REVIEW_COOLDOWN_DAYS,
  MINOR_REVIEW_QUEUE,
  minorClearedSql,
  minorKeptSql,
  minorRuledSql,
  OWNER_ACTOR,
  OWNER_MINOR_FLAG_ACTIVITY,
  OWNER_MINOR_REVIEW_ACTIVITY,
} from '@civitai/shared/minor-review-activity';
import { NsfwLevel } from '~/server/common/enums';
import { hasBlockMarkerSql } from '~/server/common/image-visibility';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import {
  APPEAL_FEE,
  chargeAndRecordAppealFee,
  refundAppealFeeOnce,
} from '~/server/services/report.service';
import { afterImagesFlagWritten } from '~/server/services/image.service';
import { resolveUsageLimit } from '~/server/services/usage-limit-config.service';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';
import { MINOR_REVIEW_UNAVAILABLE } from '~/shared/constants/minor-review.constants';
import type { UsageLimitSubject } from '~/shared/constants/usage-limits';

// An image's owner may flag it as showing a minor, and may ask a moderator to review the flag.
// The owner can only tighten: nothing here clears `minor`.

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

/** The owner's free daily budget (the review-request cap); `null` when it does not apply to them. */
export type FreeReviewLimit = number | null;

async function getFreeReviewLimit(subject: UsageLimitSubject): Promise<FreeReviewLimit> {
  const resolved = await resolveUsageLimit('images.minor-review-requests', subject);
  return resolved.applies ? resolved.limit : null;
}

/** Owner's queued flags and free review requests in the last day share one budget (the
 *  review-request cap); paid requests count only against the paid cap. Read under applyOwnerMinor's
 *  lock. */
const ownerQueueBudgetLeftSql = (userId: number, freeLimit: FreeReviewLimit) =>
  freeLimit === null
    ? Prisma.sql`TRUE`
    : Prisma.sql`(
    SELECT count(*) FROM "ModActivity" q
    WHERE q."userId" = ${userId} AND q.details->>'by' = ${OWNER_ACTOR} AND q.details->>'queued' = 'true'
      AND q.activity IN (${OWNER_MINOR_FLAG_ACTIVITY}, ${OWNER_MINOR_REVIEW_ACTIVITY})
      AND NOT q.details ? 'fee'
      AND q."createdAt" > now() - interval '1 day'
  ) < ${freeLimit}`;

/** A flagged image that is in no review queue and had no moderator ruling on the flag within the
 *  cooldown. */
const reviewableSql = Prisma.sql`
  "Image".minor AND "Image"."needsReview" IS NULL AND ${notRuledRecentlySql}`;
/** `reviewableSql` plus the owner's free daily queue budget. Every failed condition gives the owner
 *  the same answer, so the refusal never says which one held. */
const requestableSql = (userId: number, freeLimit: FreeReviewLimit) => Prisma.sql`
  ${reviewableSql} AND ${ownerQueueBudgetLeftSql(userId, freeLimit)}`;

/** The owner's paid review requests in the last day are under the paid cap. Authoritative only in
 *  the write (`writeOwnerMinor`, under the owner's lock); the precheck and state reads are advisory. */
const paidBudgetLeftSql = (userId: number, paidLimit: number) => Prisma.sql`(
    SELECT count(*) FROM "ModActivity" q
    WHERE q."userId" = ${userId} AND q.details->>'by' = ${OWNER_ACTOR}
      AND q.activity = ${OWNER_MINOR_REVIEW_ACTIVITY} AND q.details ? 'fee'
      AND q."createdAt" > now() - interval '1 day'
  ) < ${paidLimit}`;

/** A paid request: requestable in every way except the free budget, which is spent, with room
 *  under the paid cap. Past the paid cap the owner gets the same generic refusal as anywhere else. */
const paidRequestableSql = (userId: number, freeLimit: FreeReviewLimit, paidLimit: number) =>
  Prisma.sql`
  ${reviewableSql} AND NOT ${ownerQueueBudgetLeftSql(userId, freeLimit)}
  AND ${paidBudgetLeftSql(userId, paidLimit)}`;

/**
 * The minor rule outranks the rating, so a flag on a >PG-13 image queues it unless another queue
 * holds it or a moderator ruled within the cooldown. A free request needs free budget left; a paid
 * one needs it spent and room under the paid cap.
 */
export function ownerMinorWrite(
  action: OwnerMinorAction,
  userId: number,
  freeLimit: FreeReviewLimit,
  paid?: { paidLimit: number }
) {
  if (action === 'flag')
    return {
      where: Prisma.sql`NOT "Image".minor`,
      queues: Prisma.sql`"Image"."needsReview" IS NULL AND "Image"."nsfwLevel" > ${NsfwLevel.PG13}
        AND ${notRuledRecentlySql} AND ${ownerQueueBudgetLeftSql(userId, freeLimit)}`,
      set: Prisma.sql`minor = TRUE, "needsReview" = CASE
        WHEN before.queues AND "needsReview" IS NULL THEN ${MINOR_REVIEW_QUEUE} ELSE "needsReview" END`,
      activity: OWNER_MINOR_FLAG_ACTIVITY,
    };
  return {
    where: paid
      ? paidRequestableSql(userId, freeLimit, paid.paidLimit)
      : requestableSql(userId, freeLimit),
    queues: Prisma.sql`TRUE`,
    set: Prisma.sql`"needsReview" = ${MINOR_REVIEW_QUEUE}`,
    activity: OWNER_MINOR_REVIEW_ACTIVITY,
  };
}

/** Advisory lock class for an owner's minor-queue budget: concurrent writes by one owner take
 *  turns, so each reads the budget the last one left. */
const OWNER_MINOR_BUDGET_LOCK_CLASS = 0x4f4d0001;

type Written = { id: number; queued: boolean };

async function applyOwnerMinor(
  action: OwnerMinorAction,
  imageId: number,
  userId: number,
  subject: UsageLimitSubject
) {
  const write = ownerMinorWrite(action, userId, await getFreeReviewLimit(subject));
  const row = await dbWrite.$transaction((tx) => writeOwnerMinor(tx, write, imageId, userId));
  if (!row) return null;

  await afterImagesFlagWritten({ ids: [row.id], flag: 'minor' });
  return row;
}

/** The owner's write and its ModActivity row, on `tx`. `fee` is a paid request's fee prefix,
 *  stored on the row as `details.fee`: what the paid cap counts and the refund sweep reads. */
async function writeOwnerMinor(
  tx: Prisma.TransactionClient,
  write: ReturnType<typeof ownerMinorWrite>,
  imageId: number,
  userId: number,
  fee?: string
): Promise<Written | undefined> {
  const feeDetails = fee
    ? Prisma.sql`jsonb_build_object('fee', ${fee}::text)`
    : Prisma.sql`'{}'::jsonb`;
  // The budget read below runs after this, in its own statement, so it sees the last write's row.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${OWNER_MINOR_BUDGET_LOCK_CLASS}::int, ${userId}::int)`;
  // One statement so the ModActivity row cannot be missing.
  const [row] = await tx.$queryRaw<Written[]>`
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
        jsonb_build_object('by', ${OWNER_ACTOR}::text, 'queued', COALESCE(queued, FALSE))
          || ${feeDetails},
        clock_timestamp()
      FROM written
      ON CONFLICT DO NOTHING
    )
    SELECT id, COALESCE(queued, FALSE) AS queued FROM written
  `;
  return row;
}

/** Flags the caller's own image as showing a minor. Already flagged is a no-op. */
export async function ownerFlagImageMinor({
  imageId,
  userId,
  limitSubject = { id: userId },
}: {
  imageId: number;
  userId: number;
  /** Who the free budget is resolved for: the session user. */
  limitSubject?: UsageLimitSubject;
}) {
  const written = await applyOwnerMinor('flag', imageId, userId, limitSubject);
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
  limitSubject = { id: userId },
}: {
  imageId: number;
  userId: number;
  limitSubject?: UsageLimitSubject;
}) {
  const written = await applyOwnerMinor('requestReview', imageId, userId, limitSubject);
  if (!written) throw throwBadRequestError(MINOR_REVIEW_UNAVAILABLE);
  return { requested: true };
}

async function getPaidReviewLimit() {
  return (await resolveUsageLimit('images.minor-review-paid-requests', undefined)).limit;
}

/** A paid request's fee prefix. Same on every retry of one request (the client's key), so the
 *  ledger holds one charge for it; `appeal-` so the appeal fee's refund by prefix refunds it. */
export const minorReviewFeePrefix = (userId: number, imageId: number, idempotencyKey: string) =>
  `appeal-k-${userId}-minor-review-${imageId}-${idempotencyKey}`;

/** What the owner is told when the ledger declines a paid request's fee. */
export const MINOR_REVIEW_FEE_DECLINED =
  "We couldn't charge the review fee. Check your Buzz balance and try again.";

/** The Buzz side of a paid request: the appeal fee's keyed charge, its one-time refund, and whether
 *  the ledger holds a charge under a prefix with a leg not yet refunded. */
export type MinorReviewFeeLedger = {
  chargeAndRecord: typeof chargeAndRecordAppealFee;
  refundOnce: typeof refundAppealFeeOnce;
  holdsUnrefundedCharge: (prefix: string, userId: number) => Promise<boolean>;
};
const appealFeeLedger: MinorReviewFeeLedger = {
  chargeAndRecord: chargeAndRecordAppealFee,
  refundOnce: refundAppealFeeOnce,
  // A failed read is "may have gone through", not "unavailable": this retry may be the one that
  // settles a charge.
  holdsUnrefundedCharge: async (prefix, userId) => {
    const { readPrefixRefundState } = await import('~/server/services/buzz-keyed-charge');
    const state = await readPrefixRefundState(prefix, { userId, amount: APPEAL_FEE });
    return state.missing.length > 0;
  },
};

/**
 * Sends the caller's own minor-flagged image for review past the free daily budget, at the appeal
 * fee. Charge first, then record under the fee key's lock (`chargeAndRecordAppealFee`): a charge
 * that throws records nothing; a record refused after the charge (the image stopped being
 * requestable, the paid cap filled) refunds it; a retry with the same key reuses the one charge.
 */
export async function requestPaidImageMinorReview(
  {
    imageId,
    userId,
    buzzType,
    idempotencyKey,
    limitSubject = { id: userId },
  }: {
    imageId: number;
    userId: number;
    buzzType: BuzzSpendType;
    idempotencyKey: string;
    limitSubject?: UsageLimitSubject;
  },
  ledger: MinorReviewFeeLedger = appealFeeLedger
) {
  const [freeLimit, paidLimit] = await Promise.all([
    getFreeReviewLimit(limitSubject),
    getPaidReviewLimit(),
  ]);
  const prefix = minorReviewFeePrefix(userId, imageId, idempotencyKey);
  // Checked before charging, so a request that cannot be recorded is not charged and refunded.
  // A retry of a request already recorded skips this and is answered by the record. So does a
  // retry whose key already holds a charge with no refund (its record failed and its refund did
  // not land, or the image stopped being requestable since): it records the charge or refunds it.
  // The ledger is read only for the caller's own image, so a refusal costs no Buzz call otherwise.
  const [state] = await dbWrite.$queryRaw<{ paid: boolean; recorded: boolean }[]>`
    SELECT (${ownerImageSql(imageId, userId)} AND ${paidRequestableSql(
    userId,
    freeLimit,
    paidLimit
  )}) AS paid,
      EXISTS (${recordedFeeSql(imageId, prefix)}) AS recorded
    FROM "Image" WHERE "Image".id = ${imageId} AND "Image"."userId" = ${userId}
  `;
  if (
    !state ||
    (!state.paid && !state.recorded && !(await ledger.holdsUnrefundedCharge(prefix, userId)))
  )
    throw throwBadRequestError(MINOR_REVIEW_UNAVAILABLE);

  const { ROUTINE_REFUSAL_REFUND_ATTEMPTS } = await import('~/server/services/buzz-charge-lock');
  const write = ownerMinorWrite('requestReview', userId, freeLimit, { paidLimit });
  const row = await ledger.chargeAndRecord({
    prefix,
    userId,
    buzzType,
    description: `Minor flag review fee for image ${imageId}`,
    declinedMessage: MINOR_REVIEW_FEE_DECLINED,
    findRecorded: async (tx) => {
      const [found] = await tx.$queryRaw<Written[]>`
        SELECT "entityId" AS id, TRUE AS queued FROM (${recordedFeeSql(imageId, prefix)}) r`;
      return found;
    },
    record: async (tx) => {
      const written = await writeOwnerMinor(tx, write, imageId, userId, prefix);
      if (!written) throw throwBadRequestError(MINOR_REVIEW_UNAVAILABLE);
      return written;
    },
    // A refused record is routine, and the client may never retry it, so this request retries the
    // refund itself rather than leave it to a retry.
    refundAttempts: ROUTINE_REFUSAL_REFUND_ATTEMPTS,
  });

  // Also on a retry answered by the existing record: the first request may have failed after its
  // record committed, before this ran.
  await afterImagesFlagWritten({ ids: [row.id], flag: 'minor' });
  return { requested: true };
}

const recordedFeeSql = (imageId: number, prefix: string) => Prisma.sql`
  SELECT "entityId" FROM "ModActivity"
  WHERE "entityType" = 'image' AND "entityId" = ${imageId}
    AND activity = ${OWNER_MINOR_REVIEW_ACTIVITY} AND details->>'fee' = ${prefix}`;

/**
 * Whether the owner may request a review now, and its price when only the free daily budget stands
 * in the way. Every other blocker hides the button with no price, so the price says nothing about
 * queue, cooldown or ruling state. Read errors propagate, so a caller shows no button.
 */
export type OwnerMinorReviewState = {
  canRequest: boolean;
  price?: number;
  /** Set when the owner's free daily requests are used up: the daily free limit. */
  freeLimitReached?: number;
};

export async function getOwnerMinorReviewState({
  imageId,
  userId,
  paidEnabled = false,
  limitSubject = { id: userId },
}: {
  imageId: number;
  userId: number;
  paidEnabled?: boolean;
  limitSubject?: UsageLimitSubject;
}): Promise<OwnerMinorReviewState> {
  const [freeLimit, paidLimit] = await Promise.all([
    getFreeReviewLimit(limitSubject),
    paidEnabled ? getPaidReviewLimit() : 0,
  ]);
  const [row] = await dbWrite.$queryRaw<{ free: boolean; paid: boolean; spent: boolean }[]>`
    SELECT (${requestableSql(userId, freeLimit)}) AS free,
      (${
        paidEnabled ? paidRequestableSql(userId, freeLimit, paidLimit) : Prisma.sql`FALSE`
      }) AS paid,
      NOT ${ownerQueueBudgetLeftSql(userId, freeLimit)} AS spent
    FROM "Image" WHERE ${ownerImageSql(imageId, userId)}
  `;
  if (row?.free === true) return { canRequest: true };
  if (row?.paid === true) return { canRequest: true, price: APPEAL_FEE };
  // The spent budget is the owner's own count, the same on every image, so naming it says
  // nothing about this image's queue or ruling state.
  if (row?.spent === true && freeLimit !== null)
    return { canRequest: false, freeLimitReached: freeLimit };
  return { canRequest: false };
}

/** The ModActivity row that marks a paid request's fee as refunded, so the sweep passes it by. */
export const MINOR_REVIEW_FEE_REFUNDED_ACTIVITY = 'minorReviewFeeRefunded';
/** A paid request with no moderator ruling this long after it is refunded; it stays queued. */
export const MINOR_REVIEW_UNRULED_REFUND_DAYS = 14;
/** How far back the 10-minute sweep reads: a run missed for less than this is caught up. */
const SWEEP_LOOKBACK_DAYS = 2;
/** How far back the daily catch-up reads, for refunds that failed or were missed past the sweep's
 *  window. Longer than that, a fee stays charged; the error log is the trace. */
export const MINOR_REVIEW_REFUND_CATCH_UP_DAYS = 30;

type DueRefund = {
  requestId: number;
  userId: number;
  imageId: number;
  fee: string;
  reason: 'released' | 'unruled';
};

/**
 * Paid review requests owed their fee back, and not yet marked refunded:
 * - released: a moderator's not-a-minor ruling on the image after the request, through any door
 *   `minorClearedSql` counts (the queue's clear, a queue accept that left the image unflagged, a
 *   moderator's own `minor:false`); never a row the owner wrote, and never the owner's own account
 *   even when it is a moderator's. A kept ruling, or a release dated before the request, is not one.
 *   Nothing the owner does alone (delete, re-upload, edit) writes a release.
 * - unruled: no moderator ruling of any kind on the image `MINOR_REVIEW_UNRULED_REFUND_DAYS` after
 *   the request, with the image still there and not blocked. A deleted or blocked image is not
 *   refunded: the flag was not overturned.
 * Releases are read from the last `lookbackDays` (`createdAt` index), then joined back to the
 * request on the image (entity index); unruled requests from a `lookbackDays` band at the cutoff.
 */
async function getDueMinorReviewRefunds(lookbackDays: number): Promise<DueRefund[]> {
  const notRefunded = (r: string) =>
    Prisma.raw(`NOT EXISTS (
    SELECT 1 FROM "ModActivity" m
    WHERE m."entityType" = 'image' AND m."entityId" = ${r}."entityId"
      AND m.activity = '${MINOR_REVIEW_FEE_REFUNDED_ACTIVITY}' AND m.details->>'fee' = ${r}.details->>'fee'
  )`);
  const paidRequest = (r: string) =>
    Prisma.raw(`${r}."entityType" = 'image'
    AND ${r}.activity = '${OWNER_MINOR_REVIEW_ACTIVITY}' AND ${r}.details->>'by' = '${OWNER_ACTOR}'
    AND ${r}.details ? 'fee'`);
  return dbWrite.$queryRaw<DueRefund[]>`
    SELECT DISTINCT r.id AS "requestId", r."userId", r."entityId" AS "imageId",
      r.details->>'fee' AS fee, 'released'::text AS reason
    FROM "ModActivity" ruled
    JOIN "ModActivity" r ON r."entityType" = 'image' AND r."entityId" = ruled."entityId"
      AND r."createdAt" < ruled."createdAt"
    WHERE ruled."createdAt" > now() - ${Prisma.raw(`interval '${lookbackDays} days'`)}
      AND ruled."entityType" = 'image' AND ${Prisma.raw(minorClearedSql('ruled'))}
      AND ruled."userId" IS DISTINCT FROM r."userId"
      AND ${paidRequest('r')} AND ${notRefunded('r')}
      -- No ruling that kept the flag between the request and the release: a request a moderator
      -- declined is not refunded by a later release. Only a keep counts, since the main app's
      -- unblock writes its queue review row just before the release it pairs with.
      AND NOT EXISTS (
        SELECT 1 FROM "ModActivity" earlier
        WHERE earlier."entityType" = 'image' AND earlier."entityId" = r."entityId"
          AND ${Prisma.raw(minorKeptSql('earlier'))}
          AND earlier."createdAt" > r."createdAt" AND earlier."createdAt" < ruled."createdAt"
      )
    UNION ALL
    SELECT r.id, r."userId", r."entityId", r.details->>'fee', 'unruled'::text
    FROM "ModActivity" r
    JOIN "Image" i ON i.id = r."entityId"
    WHERE r."createdAt" <= now() - ${Prisma.raw(
      `interval '${MINOR_REVIEW_UNRULED_REFUND_DAYS} days'`
    )}
      AND r."createdAt" > now() - ${Prisma.raw(
        `interval '${MINOR_REVIEW_UNRULED_REFUND_DAYS + lookbackDays} days'`
      )}
      AND ${paidRequest('r')} AND ${notRefunded('r')}
      AND NOT ${hasBlockMarkerSql('i')}
      AND NOT EXISTS (
        SELECT 1 FROM "ModActivity" ruled
        WHERE ruled."entityType" = 'image' AND ruled."entityId" = r."entityId"
          AND ${Prisma.raw(minorRuledSql('ruled'))} AND ruled."createdAt" > r."createdAt"
      )
  `;
}

/**
 * Refunds every paid review request owed its fee (`getDueMinorReviewRefunds`), each once: the
 * refund runs under the fee key's lock only when the ledger shows none yet (`refundAppealFeeOnce`),
 * then a marker row stops the sweep returning it. A crash between the two is caught by the ledger
 * check on the next run. A failed refund is logged and retried while it is inside a run's lookback:
 * the 10-minute sweep's two days, then the daily catch-up's `MINOR_REVIEW_REFUND_CATCH_UP_DAYS`.
 */
export async function refundDueMinorReviewFees(
  ledger: MinorReviewFeeLedger = appealFeeLedger,
  { lookbackDays = SWEEP_LOOKBACK_DAYS }: { lookbackDays?: number } = {}
) {
  const due = await getDueMinorReviewRefunds(lookbackDays);
  let refunded = 0;
  let failed = 0;
  for (const item of due) {
    try {
      const result = await ledger.refundOnce({
        prefix: item.fee,
        userId: item.userId,
        description: `Refund minor flag review fee for image ${item.imageId}`,
      });
      await dbWrite.$executeRaw`
        INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details)
        VALUES (${item.userId}, 'image', ${MINOR_REVIEW_FEE_REFUNDED_ACTIVITY}, ${item.imageId},
          jsonb_build_object('fee', ${item.fee}::text, 'reason', ${item.reason}::text,
            'requestId', ${item.requestId}::int, 'refunded', ${result.refunded}::boolean))
      `;
      if (result.refunded) refunded++;
      logToAxiom({
        type: 'info',
        name: 'minor-review-fee-refund',
        reason: item.reason,
        imageId: item.imageId,
        userId: item.userId,
        payload: { requestId: item.requestId, alreadyRefunded: !result.refunded },
      });
    } catch (e) {
      failed++;
      logToAxiom({
        type: 'error',
        name: 'minor-review-fee-refund',
        message: 'Failed to refund minor flag review fee',
        reason: item.reason,
        imageId: item.imageId,
        userId: item.userId,
        payload: { requestId: item.requestId },
        error: (e as Error).message,
      });
    }
  }
  return { due: due.length, refunded, failed };
}
