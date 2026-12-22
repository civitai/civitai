import type { ReactNode } from 'react';
import { createContext, useContext, useMemo } from 'react';
import { useRegisterOrder } from '~/components/ImageGeneration/utils/generationImage.select';
import {
  GENERATOR_QUEUE_INPUT,
  matchesMarkerTags,
  useGetTextToImageRequests,
} from '~/components/ImageGeneration/utils/generationRequestHooks';
import {
  type OutputPostState,
  usePostedOutputs,
} from '~/components/ImageGeneration/utils/usePostedOutputs';
import {
  useGenerationDisputes,
  type GenerationDisputes,
} from '~/components/GenerationDispute/useGenerationDisputes';

type GeneratedRequests = ReturnType<typeof useGetTextToImageRequests>;

const GeneratedRequestsContext = createContext<GeneratedRequests | null>(null);
// Its own context so output tiles re-render when the posted set changes, not on every queue poll.
const PostedOutputsContext = createContext<Map<string, OutputPostState> | null>(null);
// The viewer's generation disputes; null with the flag off, before the read, or outside the provider.
const GenerationDisputesContext = createContext<GenerationDisputes | null>(null);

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

  const postedOutputs = usePostedOutputs(data);
  const disputes = useGenerationDisputes(data);

  return (
    <GeneratedRequestsContext.Provider value={result}>
      <PostedOutputsContext.Provider value={postedOutputs}>
        <GenerationDisputesContext.Provider value={disputes}>
          {children}
        </GenerationDisputesContext.Provider>
      </PostedOutputsContext.Provider>
    </GeneratedRequestsContext.Provider>
  );
}

/** Undefined outside the provider, so surfaces that don't mount it show no badge. */
export function useOutputPostState(blobId: string) {
  return useContext(PostedOutputsContext)?.get(blobId);
}

/** The viewer's generation disputes; null when there is nothing to show (see the context). */
export function useGenerationDisputesContext() {
  return useContext(GenerationDisputesContext);
}

export function useGeneratedRequestsContext() {
  const ctx = useContext(GeneratedRequestsContext);
  if (!ctx)
    throw new Error('useGeneratedRequestsContext must be used within a GeneratedRequestsProvider');
  return ctx;
}
