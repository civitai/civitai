import { TRPCError } from '@trpc/server';
import type { TRPC_ERROR_CODE_KEY } from '@trpc/server/rpc';
import type { ProtectedContext } from '~/server/createContext';
import { getUserResourceReviewHandler } from '~/server/controllers/resourceReview.controller';
import { getUserEngagedModelVersionsHandler } from '~/server/controllers/user.controller';
import type { GetModelViewerStateInput } from '~/server/schema/model.schema';
import { handleLogError } from '~/server/utils/errorHandling';

/** One read's outcome: its answer, or the tRPC error code it failed with. */
export type ModelViewerStateHalf<T> =
  | { status: 'ok'; data: T }
  | { status: 'error'; code: TRPC_ERROR_CODE_KEY };

export type ModelViewerState = {
  resourceReviews: ModelViewerStateHalf<Awaited<ReturnType<typeof getUserResourceReviewHandler>>>;
  engagedModelVersions: ModelViewerStateHalf<
    Awaited<ReturnType<typeof getUserEngagedModelVersionsHandler>>
  >;
};

function toHalf<T>(result: PromiseSettledResult<T>, read: string): ModelViewerStateHalf<T> {
  if (result.status === 'fulfilled') return { status: 'ok', data: result.value };
  const error = result.reason;
  // Its own procedure's failure reached the tRPC error log; settled here, it would not.
  handleLogError(error instanceof Error ? error : new Error(String(error)), 'model-viewer-state', {
    read,
  });
  return {
    status: 'error',
    code: error instanceof TRPCError ? error.code : 'INTERNAL_SERVER_ERROR',
  };
}

/**
 * What the model page asks about its signed-in viewer, in one call: the answers of
 * `resourceReview.getUserResourceReview({ modelId })` and `user.getEngagedModelVersions({ id: modelId })`,
 * through the same handlers, run side by side. The client seeds those two queries' caches from it
 * (`useModelViewerStateReady`), so each `data` must stay exactly what its own procedure returns.
 *
 * Settled one by one: a read that fails comes back as its error code and the other is still
 * answered, so the client re-sends only the failed read.
 */
export const getModelViewerStateHandler = async ({
  input: { modelId },
  ctx,
}: {
  input: GetModelViewerStateInput;
  ctx: ProtectedContext;
}): Promise<ModelViewerState> => {
  const [resourceReviews, engagedModelVersions] = await Promise.allSettled([
    getUserResourceReviewHandler({ input: { modelId }, ctx }),
    getUserEngagedModelVersionsHandler({ input: { id: modelId }, ctx }),
  ]);
  return {
    resourceReviews: toHalf(resourceReviews, 'resourceReview.getUserResourceReview'),
    engagedModelVersions: toHalf(engagedModelVersions, 'user.getEngagedModelVersions'),
  };
};
