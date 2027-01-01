import { notifyManager } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { isRequestsPaused } from '~/utils/trpc-requests-paused';
import { trpc } from '~/utils/trpc';

/**
 * Error codes a re-sent read would only fail with again: the viewer's session or token, or a rate
 * limit. On these the two reads are not sent on their own.
 */
const REPEATING_CODES = new Set(['UNAUTHORIZED', 'FORBIDDEN', 'TOO_MANY_REQUESTS']);
const worthResending = (code: string | undefined) => !code || !REPEATING_CODES.has(code);

/**
 * The model page's two viewer reads — `resourceReview.getUserResourceReview({ modelId })` and
 * `user.getEngagedModelVersions({ id: modelId })` — in one request, `model.getViewerState`.
 *
 * It answers nothing itself: it seeds those two queries' caches with each read's answer, under
 * exactly the keys their readers use, so every reader, `setData` and invalidation of them works as
 * before. Returns, per read, whether that read's own query may run now; each reader ANDs it into
 * its own `enabled`:
 *
 * - while the combined request is the one fetching, false: the readers would send the same two
 *   requests it replaces;
 * - a read the combined reply answered: true once its key holds the answer (seeded here) — with the
 *   app's `staleTime: Infinity` an observer of a key that holds data sends nothing — and from then
 *   on, so a later reset or invalidation of the key refetches as before;
 * - a read the reply marks failed, or both when the whole request fails: true, so only the failed
 *   read is sent on its own — unless the failure would just repeat (`REPEATING_CODES`, a paused
 *   request limit), when it stays false;
 * - the combined request not wanted (signed out, muted, or a key already filled by a server
 *   prefetch or an earlier view): true, the reads behave as before.
 *
 * The combined request runs only when NEITHER key holds data, so a key already cached is never
 * overwritten, and a viewer the review read skips (muted) keeps the engagement read alone.
 */
export function useModelViewerStateReady(modelId: number) {
  const currentUser = useCurrentUser();
  const queryUtils = trpc.useUtils();

  const hasReviews =
    queryUtils.resourceReview.getUserResourceReview.getData({ modelId }) !== undefined;
  const hasEngaged = queryUtils.user.getEngagedModelVersions.getData({ id: modelId }) !== undefined;
  const wanted = !!currentUser && !currentUser.muted && !hasReviews && !hasEngaged;

  const { data, error } = trpc.model.getViewerState.useQuery(
    { modelId },
    {
      enabled: wanted,
      // Held only while mounted: a later mount must not re-seed a key from an old answer.
      gcTime: 0,
      // No retry: a transient failure already falls back to the two reads, which retry as usual,
      // and a repeating one (auth, rate limit) would only fail again.
      retry: false,
      // Nor when another reader of it mounts after it failed (React Query re-sends a failed query
      // to each new observer by default).
      retryOnMount: false,
    }
  );
  const [seeded, setSeeded] = useState<{ modelId: number; reviews: boolean; engaged: boolean }>();

  useEffect(() => {
    if (!data) return;
    const { resourceReviews, engagedModelVersions } = data;
    // One batch, so no observer renders between the two writes and sees one key filled.
    notifyManager.batch(() => {
      if (
        resourceReviews.status === 'ok' &&
        queryUtils.resourceReview.getUserResourceReview.getData({ modelId }) === undefined
      )
        queryUtils.resourceReview.getUserResourceReview.setData({ modelId }, resourceReviews.data);
      if (
        engagedModelVersions.status === 'ok' &&
        queryUtils.user.getEngagedModelVersions.getData({ id: modelId }) === undefined
      )
        queryUtils.user.getEngagedModelVersions.setData({ id: modelId }, engagedModelVersions.data);
    });
    setSeeded({
      modelId,
      reviews: resourceReviews.status === 'ok',
      engaged: engagedModelVersions.status === 'ok',
    });
  }, [data, modelId, queryUtils]);

  if (data) {
    const half = (answer: { status: 'ok' } | { status: 'error'; code: string }, has: boolean) =>
      answer.status === 'ok' ? has : worthResending(answer.code);
    const wasSeeded = seeded?.modelId === modelId ? seeded : undefined;
    return {
      reviews: half(data.resourceReviews, hasReviews || !!wasSeeded?.reviews),
      engaged: half(data.engagedModelVersions, hasEngaged || !!wasSeeded?.engaged),
    };
  }
  if (error) {
    const resend = !isRequestsPaused(error) && worthResending(error.data?.code);
    return { reviews: resend, engaged: resend };
  }
  return { reviews: !wanted, engaged: !wanted };
}
