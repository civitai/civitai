import type { ProtectedContext } from '~/server/createContext';
import { getUserResourceReviewHandler } from '~/server/controllers/resourceReview.controller';
import { getUserEngagedModelVersionsHandler } from '~/server/controllers/user.controller';
import type { GetModelViewerStateInput } from '~/server/schema/model.schema';

/**
 * What the model page asks about its signed-in viewer, in one call: the answers of
 * `resourceReview.getUserResourceReview({ modelId })` and `user.getEngagedModelVersions({ id: modelId })`,
 * through the same handlers, run side by side. The client seeds those two queries' caches from it
 * (`useModelViewerStateReady`), so each field must stay exactly what its own procedure returns.
 */
export const getModelViewerStateHandler = async ({
  input: { modelId },
  ctx,
}: {
  input: GetModelViewerStateInput;
  ctx: ProtectedContext;
}) => {
  const [resourceReviews, engagedModelVersions] = await Promise.all([
    getUserResourceReviewHandler({ input: { modelId }, ctx }),
    getUserEngagedModelVersionsHandler({ input: { id: modelId }, ctx }),
  ]);
  return { resourceReviews, engagedModelVersions };
};
