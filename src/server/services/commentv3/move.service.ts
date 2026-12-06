import { dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import {
  getBlockCheckOwnerIds,
  throwIfBlockedByOwners,
} from '~/server/services/block-check.service';
import { commentSurface, type CommentReadContext } from '~/server/services/commentv3/surfaces';
import {
  moveCommentThread,
  prismaRunner,
  type MovedCommentV3,
  type SqlRunner,
} from '~/server/services/commentv3/write.service';
import type { ProtectedContext } from '~/server/createContext';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import type { SessionUser } from '~/types/session';

type Section = { entityType: string; entityId: number };

const refused = (reason: string, error: unknown) =>
  throwBadRequestError(`Not moved: ${reason} (${(error as Error)?.message || 'refused'}).`);

async function refuseUnless(reason: string, check: () => Promise<unknown> | undefined) {
  try {
    await check();
  } catch (error) {
    throw refused(reason, error);
  }
}

export type MoveChecks = {
  surface: typeof commentSurface;
  ownerOf: (section: Section) => Promise<number | undefined>;
  assertNotBlocked: (userId: number, ownerId: number | undefined) => Promise<void>;
};

const moveChecks: MoveChecks = {
  surface: commentSurface,
  ownerOf: async ({ entityType, entityId }) =>
    (
      await getBlockCheckOwnerIds({
        entityType: entityType as Parameters<typeof getBlockCheckOwnerIds>[0]['entityType'],
        entityId,
      })
    )[0],
  assertNotBlocked: (userId, ownerId) => throwIfBlockedByOwners({ userId, ownerIds: [ownerId] }),
};

/**
 * A move must pass every check a post there would: the source must be visible signed out (so a move
 * cannot publish text from a section only some can see), and each live author must be able to see,
 * write to and post on the target, and not be in a block with its owner. Run as the author, never
 * as the moderator, whose role would excuse them. `signedOutFeatures` must be computed with no user:
 * the moderator's own flags include mod-only ones (`music`) that would pass a gated section.
 */
export async function assertMoveAllowed(
  { from, to, rows }: { from: Section; to: Section; rows: MovedCommentV3[] },
  signedOutFeatures: FeatureAccess,
  checks: MoveChecks = moveChecks
) {
  const signedOut = { features: signedOutFeatures } as CommentReadContext;
  await refuseUnless('the source section is not visible signed out', () =>
    checks.surface(from.entityType).assertVisible?.(from.entityId, signedOut)
  );

  const target = checks.surface(to.entityType);
  const ownerId = await checks.ownerOf(to);
  const authors = [...new Set(rows.filter((r) => !r.deletedAt).map((r) => r.userId))];
  // The target is only checked as its authors, so a thread with none would skip every check.
  if (!authors.length) throw refused('the thread has no live comment', undefined);
  for (const userId of authors) {
    const ctx = {
      user: { id: userId, isModerator: false } as SessionUser,
      features: signedOutFeatures,
    } as ProtectedContext;
    await refuseUnless(`the target is not visible to author ${userId}`, () =>
      target.assertVisible?.(to.entityId, ctx)
    );
    await refuseUnless(`the target is not writable for author ${userId}`, async () => {
      await target.assertWritable?.(to.entityId, ctx);
      await target.assertOpen?.(to.entityId, ctx);
    });
    await refuseUnless(`author ${userId} and the target owner are blocked`, () =>
      checks.assertNotBlocked(userId, ownerId)
    );
  }
}

type CountProcessors = Partial<Record<string, { queueUpdate(ids: number[]): Promise<unknown> }>>;

const countProcessors = async (): Promise<CountProcessors> => {
  const metrics = await import('~/server/metrics');
  return {
    article: metrics.articleMetrics,
    post: metrics.postMetrics,
    model: metrics.modelMetrics,
    bounty: metrics.bountyMetrics,
    model3d: metrics.model3dMetrics,
  };
};

/** Queues each section's comment count for its next metric run, on the kinds that keep one. */
export async function refreshCommentCounts(sections: Section[], processors?: CountProcessors) {
  const byKind = processors ?? (await countProcessors());
  for (const { entityType, entityId } of sections)
    await byKind[entityType]?.queueUpdate([entityId]);
}

export type MoveDeps = {
  inTransaction: <T>(fn: (db: SqlRunner) => Promise<T>) => Promise<T>;
  checks?: MoveChecks;
  processors?: CountProcessors;
};

const moveDeps: MoveDeps = {
  inTransaction: (fn) => dbWrite.$transaction((tx) => fn(prismaRunner(tx)), { timeout: 60_000 }),
};

/**
 * Moves a top-level comment and its replies to another section, in one transaction that rolls back
 * on any refusal. A pin is the source owner's choice, so the move clears it.
 */
export async function moveCommentV3Thread(
  {
    commentId,
    to,
    signedOutFeatures,
  }: { commentId: number; to: Section; signedOutFeatures: FeatureAccess },
  { inTransaction, checks, processors }: MoveDeps = moveDeps
) {
  const moved = await inTransaction(async (db) => {
    const result = await moveCommentThread(db, { id: commentId, ...to });
    await assertMoveAllowed(result, signedOutFeatures, checks);
    return result;
  });
  try {
    await refreshCommentCounts([moved.from, moved.to], processors);
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'comment-move',
      message: 'Moved, but queueing the comment count refresh failed',
      details: { error: safeError(e) },
      payload: { commentId, from: moved.from, to: moved.to },
    });
  }
  return {
    moved: moved.rows.length,
    from: moved.from,
    to: moved.to,
    unpinned: moved.unpinned,
    commentIds: moved.rows.map((r) => r.id),
  };
}
