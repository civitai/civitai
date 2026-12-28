import { notifyManager } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { trpc } from '~/utils/trpc';

/**
 * The model page's two viewer reads — `resourceReview.getUserResourceReview({ modelId })` and
 * `user.getEngagedModelVersions({ id: modelId })` — in one request, `model.getViewerState`.
 *
 * It answers nothing itself: on success it seeds those two queries' caches with exactly the keys
 * their readers use, so every reader, `setData` and invalidation of them works as before. Returns
 * whether those two queries may run now; each reader ANDs it into its own `enabled`:
 *
 * - while the combined request is the one fetching, false: the readers would send the same two
 *   requests it replaces;
 * - once both keys hold data (seeded here, prefetched on the server, or kept from an earlier view),
 *   true: with the app's `staleTime: Infinity` an observer of a key that holds data sends nothing;
 * - if the combined request fails, true: the readers fetch on their own, as before.
 *
 * The combined request runs only when NEITHER key holds data, so a key already cached is never
 * overwritten, and a viewer the review read skips (muted) keeps the engagement read alone.
 */
export function useModelViewerStateReady(modelId: number) {
  const currentUser = useCurrentUser();
  const queryUtils = trpc.useUtils();
  const reviewsInput = { modelId };
  const engagedInput = { id: modelId };

  const hasReviews =
    queryUtils.resourceReview.getUserResourceReview.getData(reviewsInput) !== undefined;
  const hasEngaged = queryUtils.user.getEngagedModelVersions.getData(engagedInput) !== undefined;
  const wanted = !!currentUser && !currentUser.muted && !hasReviews && !hasEngaged;

  const { data, isError } = trpc.model.getViewerState.useQuery(
    { modelId },
    // Held only while mounted: a later mount must not re-seed a key from an old answer.
    { enabled: wanted, gcTime: 0 }
  );

  useEffect(() => {
    if (!data) return;
    // One batch, so no observer renders between the two writes and sees one key filled.
    notifyManager.batch(() => {
      if (queryUtils.resourceReview.getUserResourceReview.getData({ modelId }) === undefined)
        queryUtils.resourceReview.getUserResourceReview.setData({ modelId }, data.resourceReviews);
      if (queryUtils.user.getEngagedModelVersions.getData({ id: modelId }) === undefined)
        queryUtils.user.getEngagedModelVersions.setData({ id: modelId }, data.engagedModelVersions);
    });
  }, [data, modelId, queryUtils]);

  return !wanted || isError;
}
