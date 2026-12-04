import type { ReactNode } from 'react';
import { createContext, useContext, useMemo } from 'react';
import { useRegisterOrder } from '~/components/ImageGeneration/utils/generationImage.select';
import {
  GENERATOR_QUEUE_INPUT,
  matchesMarkerTags,
  useGetTextToImageRequests,
} from '~/components/ImageGeneration/utils/generationRequestHooks';
import { usePostedOutputIds } from '~/components/ImageGeneration/utils/usePostedOutputIds';

type GeneratedRequests = ReturnType<typeof useGetTextToImageRequests>;

const GeneratedRequestsContext = createContext<GeneratedRequests | null>(null);
// Its own context so output tiles re-render when the posted set changes, not on every queue poll.
const PostedOutputIdsContext = createContext<Set<string> | null>(null);

/**
 * Owns the generation workflow query for the Queue/Feed views and passes it down, so
 * the two views share one fetch and one infinite-scroll cursor instead of each calling
 * the hook. It also registers the single flat selection order (across all workflows, in
 * render order) — the same order both views display — so shift-click range selection is
 * consistent whether you're looking at the Queue or the Feed.
 */
export function GeneratedRequestsProvider({ children }: { children: ReactNode }) {
  const result = useGetTextToImageRequests(GENERATOR_QUEUE_INPUT);
  const { data, markerTags } = result;

  useRegisterOrder(
    'generated',
    useMemo(
      () =>
        data.flatMap((request) =>
          request.succeededOutput.filter((img) => matchesMarkerTags(img, markerTags))
        ),
      [data, markerTags]
    )
  );

  const postedOutputIds = usePostedOutputIds(data);

  return (
    <GeneratedRequestsContext.Provider value={result}>
      <PostedOutputIdsContext.Provider value={postedOutputIds}>
        {children}
      </PostedOutputIdsContext.Provider>
    </GeneratedRequestsContext.Provider>
  );
}

/** False outside the provider, so surfaces that don't mount it show no badge. */
export function useIsOutputPosted(blobId: string) {
  return useContext(PostedOutputIdsContext)?.has(blobId) ?? false;
}

export function useGeneratedRequestsContext() {
  const ctx = useContext(GeneratedRequestsContext);
  if (!ctx)
    throw new Error('useGeneratedRequestsContext must be used within a GeneratedRequestsProvider');
  return ctx;
}
