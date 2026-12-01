import { TRPCError } from '@trpc/server';
import { assertNotImpersonating } from '~/server/auth/refuse-while-impersonating';
import dayjs from '~/shared/utils/dayjs';

import { requiresEmailVerification } from '~/server/common/email-verification-gate';
import type { ProtectedContext } from '~/server/createContext';
import { dbRead } from '~/server/db/client';
import type {
  CreateEntityAppealInput,
  CreateReportInput,
  GetRecentAppealsInput,
} from '~/server/schema/report.schema';
import { getImageById } from '~/server/services/image.service';
import {
  assertImageReportable,
  REPORTED_CONTENT_GONE,
} from '~/server/services/image-visibility.service';
import { shownReviewImageLevelsFor } from '~/server/utils/review-image-levels';
import { assertCommentActionable } from '~/server/controllers/commentv3.controller';
import { assertPostTextVisible } from '~/server/services/post-viewer-visibility.service';
import { ReportEntity } from '~/shared/utils/report-helpers';
import {
  assertLockReviewAllowed,
  latestModelAppealOfKind,
  pendingModelAppeal,
  takeOverLockReview,
} from '~/server/services/lock-review.service';
import type { LockReviewContext } from '@civitai/shared/lock-review';
import {
  createEntityAppeal,
  assertSongReportTime,
  createReport,
  getAppealCount,
  isImageAppealRefused,
  getLatestAppeal,
  reopenAppeal,
} from '~/server/services/report.service';
import {
  isBountyFlagAppealable,
  isModelFlagAppealable,
} from '~/server/services/text-scan/flag-snapshot';
import {
  isPrismaForeignKeyViolation,
  throwAuthorizationError,
  throwBadRequestError,
  throwDbCustomError,
  throwDbError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import {
  APPEAL_REFUSED_WHILE_IMPERSONATING,
  getAppealRefusal,
  getStorylineAppealRefusal,
  IMAGE_NOT_APPEALABLE,
  isAppealableImage,
  isAppealableModel3D,
} from '~/shared/utils/appeal';
import { AppealStatus, EntityType } from '~/shared/utils/prisma/enums';
import { getAllowedAccountTypes } from '~/server/utils/buzz-helpers';

export async function createReportHandler({
  input,
  ctx,
}: {
  input: CreateReportInput;
  ctx: ProtectedContext;
}) {
  try {
    if (input.type === ReportEntity.CommentV3) await assertCommentActionable(input.id, ctx);
    if (input.type === ReportEntity.PostText) await assertPostTextVisible(input.id, ctx);
    await assertSongReportTime(input, ctx);
    // Reviews are shown only behind the flag; without it there is nothing the reporter could see.
    if (input.type === ReportEntity.ServiceDealReview && !ctx.features.creatorServicesNext)
      throw throwNotFoundError('That review is not shown.');
    // A review image the reporter cannot open is answered as an id that names no image.
    if (input.type === ReportEntity.Image)
      await assertImageReportable({
        id: input.id,
        userId: ctx.user.id,
        isModerator: ctx.user.isModerator,
        shownReviewImageLevels: shownReviewImageLevelsFor(ctx),
      });
  } catch (e) {
    throw reportError(e);
  }
  return fileReport({ input, ctx });
}

function reportError(e: unknown) {
  // The reported entity was deleted between the client rendering it and the
  // report landing, so the entity-report FK has nothing to point at. Search
  // can legitimately serve a deleted image until its index delete is batched
  // through, so this is a reachable user path, not a server fault.
  if (isPrismaForeignKeyViolation(e)) return throwNotFoundError(REPORTED_CONTENT_GONE);
  return throwDbError(e);
}

/** Files a report the caller has already checked the reporter may make. */
export async function fileReport({
  input,
  ctx,
}: {
  input: CreateReportInput;
  ctx: ProtectedContext;
}) {
  try {
    const result = await createReport({
      ...input,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
      emailVerificationRequired: requiresEmailVerification(ctx.user),
    });

    if (result) {
      await ctx.track.report({
        type: 'Create',
        entityId: input.id,
        entityType: input.type,
        reason: input.reason,
        status: result.status,
      });
    }

    return null;
  } catch (e) {
    throw reportError(e);
  }
}

async function assertNotAlreadyAppealed({
  entityType,
  entityId,
  userId,
}: {
  entityType: EntityType;
  entityId: number;
  userId: number;
}) {
  const refusal = getAppealRefusal(
    entityType,
    await getLatestAppeal({ entityType, entityId, userId })
  );
  if (refusal) throw throwBadRequestError(refusal);
}

export async function createEntityAppealHandler({
  input,
  ctx,
}: {
  input: CreateEntityAppealInput;
  ctx: ProtectedContext;
}) {
  // An appeal is the user's own act: a moderator acting as them files none and spends none of their Buzz.
  assertNotImpersonating(ctx, APPEAL_REFUSED_WHILE_IMPERSONATING);
  const { id: userId } = ctx.user;
  let skipFee = false;
  let context: LockReviewContext | undefined;
  try {
    // Check ownership before creating the appeal
    switch (input.entityType) {
      case EntityType.Image: {
        const image = await getImageById({ id: input.entityId });
        if (!image) throw throwNotFoundError('Image not found');
        if (image.userId !== userId) throw throwAuthorizationError();
        await assertNotAlreadyAppealed({ ...input, userId });
        if (!isAppealableImage(image)) throw throwBadRequestError(IMAGE_NOT_APPEALABLE);
        // A refused image still reads as a moderator block, so it gets the same words as an image
        // that is not one.
        if (await isImageAppealRefused({ imageId: image.id, userId }))
          throw throwBadRequestError(IMAGE_NOT_APPEALABLE);
        break;
      }
      case EntityType.Model3D:
        const m3d = await dbRead.model3D.findUnique({
          where: { id: input.entityId },
          select: { userId: true, status: true },
        });
        if (!m3d) throw throwNotFoundError('3D model not found');
        if (m3d.userId !== userId) throw throwAuthorizationError();
        await assertNotAlreadyAppealed({ ...input, userId });
        if (!isAppealableModel3D(m3d))
          throw throwBadRequestError('Only a 3D model removed by moderators can be appealed');
        break;
      case EntityType.Model: {
        const model = await dbRead.model.findUnique({
          where: { id: input.entityId },
          select: { userId: true, minor: true, poi: true, meta: true },
        });
        if (!model) throw throwNotFoundError('Model not found');
        if (model.userId !== userId) throw throwAuthorizationError();

        if (input.locks) {
          context = await assertLockReviewAllowed({
            modelId: input.entityId,
            userId,
            isModerator: ctx.user.isModerator,
            locks: input.locks,
          });
        } else if (!isModelFlagAppealable(model))
          // Legacy flags carry no snapshot and are deliberately excluded.
          throw throwBadRequestError('This model has no automated flag to review');

        const pending = await pendingModelAppeal({ modelId: input.entityId, userId });
        if (pending) {
          // A flag that landed on a model with a lock review open takes the row over: the review can
          // only be rejected now, and the flag must not go undisputed while it waits.
          if (!context && pending.lockReview)
            return await takeOverLockReview({ id: pending.id, message: input.message });
          throw throwBadRequestError('Your review request for this model is already under review');
        }

        // Each kind reopens only its own row, so neither erases the other's record (lock review
        // cooldown, flag appeal fee count).
        const own = await latestModelAppealOfKind({
          modelId: input.entityId,
          userId,
          lockReview: !!context,
        });
        if (own) return await reopenAppeal({ id: own.id, message: input.message, context });

        skipFee = true;
        break;
      }
      case EntityType.Bounty: {
        const bounty = await dbRead.bounty.findUnique({
          where: { id: input.entityId },
          select: { userId: true, poi: true, meta: true },
        });
        if (!bounty) throw throwNotFoundError('Bounty not found');
        if (bounty.userId !== userId) throw throwAuthorizationError();
        if (!isBountyFlagAppealable(bounty))
          throw throwBadRequestError('This bounty has no automated flag to review');

        const existing = await getLatestAppeal({ ...input, userId });
        if (existing?.status === AppealStatus.Pending)
          throw throwBadRequestError('Your review request for this bounty is already under review');
        if (existing) return await reopenAppeal({ id: existing.id, message: input.message });

        skipFee = true;
        break;
      }
      case EntityType.Storyline: {
        const storyline = await dbRead.storyline.findUnique({
          where: { id: input.entityId },
          select: { userId: true, tosViolationByScan: true, tosViolationByModerator: true },
        });
        if (!storyline) throw throwNotFoundError('Storyline not found');
        if (storyline.userId !== userId) throw throwAuthorizationError();
        const refusal = getStorylineAppealRefusal(storyline);
        if (refusal) throw throwBadRequestError(refusal);

        const existing = await getLatestAppeal({ ...input, userId });
        if (existing?.status === AppealStatus.Pending)
          throw throwBadRequestError('Your appeal for this storyline is already under review');
        if (existing) return await reopenAppeal({ id: existing.id, message: input.message });

        skipFee = true;
        break;
      }
      default:
        throw throwDbCustomError('Entity type not supported for appeals');
    }

    const appeal = await createEntityAppeal({
      entityId: input.entityId,
      entityType: input.entityType,
      message: input.message,
      context,
      userId,
      buzzType: getAllowedAccountTypes(ctx.features)[0],
      skipFee,
      idempotencyKey: input.idempotencyKey,
    });

    return appeal;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
}

export async function getRecentAppealsHandler({
  input,
  ctx,
}: {
  input: GetRecentAppealsInput;
  ctx: ProtectedContext;
}) {
  const sessionUser = ctx.user;
  try {
    const count = await getAppealCount({
      userId: sessionUser.id,
      status: [AppealStatus.Pending, AppealStatus.Rejected],
      startDate: input.startDate ?? dayjs.utc().subtract(30, 'days').toDate(),
    });

    return count;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
}
