import { useRef } from 'react';
import type { ImageFeedSearchSort } from '~/components/Image/Infinite/image-feed-search';
import {
  normalizeFeedQuery,
  searchPeriodChange,
} from '~/components/Image/Infinite/image-feed-search';
import { useFeedImageItems, useImageQueryParams } from '~/components/Image/image.utils';
import { withPlaceholderData } from '~/hooks/trpcHelpers';
import { useIsomorphicLayoutEffect } from '~/hooks/useIsomorphicLayoutEffect';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useFiltersContext } from '~/providers/FiltersProvider';
import type {
  ImageSearchUploadSearchInput,
  SemanticImageSearchInput,
} from '~/server/schema/semantic-image-search.schema';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';
import { useSearchSort } from '~/components/Search/useSearchSort';
import { pageRefusal } from '~/components/Search/search-refusal';
import { pageUploadRefusal } from '~/components/Search/ImageSearchUpload/search-upload-refusal';

const idleInput: SemanticImageSearchInput = { query: '', browsingLevel: 0, limit: 50 };

/** The feed's search text, when this viewer has feed search; otherwise undefined. */
export function useImageFeedSearchQuery() {
  const features = useFeatureFlags();
  const { query } = useImageQueryParams();
  if (!features.feedSearch) return undefined;
  return normalizeFeedQuery(query.query);
}

/** The image the feed shows "more like this" for (`?similarTo=`), when this viewer may use it. */
export function useImageFeedSimilarTo() {
  const features = useFeatureFlags();
  const { query } = useImageQueryParams();
  if (!features.feedSearch || !features.moreLikeThis) return undefined;
  return query.similarTo;
}

const IMAGE_SEARCH_SORTS: readonly ImageFeedSearchSort[] = ['newest'];

/**
 * The feed search's sort (`?searchSort=`) and whether the viewer may pick one. Without
 * `imageSearchNewestSort` it is always Best match, whatever the URL says.
 */
export function useImageFeedSearchSort() {
  const features = useFeatureFlags();
  const selectable = !!features.imageSearchNewestSort;
  const { searchSort: sort, setSearchSort: setSort } = useSearchSort(
    selectable ? IMAGE_SEARCH_SORTS : []
  );
  return { sort, selectable, setSort };
}

// The feed period a search replaced, kept across reloads until it is given back.
const SAVED_PERIOD_KEY = 'image-feed-search-saved-period';

function readSavedPeriod() {
  try {
    const value = localStorage.getItem(SAVED_PERIOD_KEY);
    return Object.values(MetricTimeframe).find((period) => period === value);
  } catch {
    return undefined;
  }
}

function writeSavedPeriod(period: MetricTimeframe | undefined) {
  try {
    if (period) localStorage.setItem(SAVED_PERIOD_KEY, period);
    else localStorage.removeItem(SAVED_PERIOD_KEY);
  } catch {
    // Without storage the period is still reset; it just can't be given back.
  }
}

/**
 * Applies `searchPeriodChange` to the saved images-feed period. Returns the period the feed should
 * use on the render before that write lands, so the first request already has it; a `?period=` on
 * the URL outranks both, as it does in `useImageFilters`.
 */
export function useSearchPeriod(searching: boolean) {
  const period = useFiltersContext((state) => state.images.period);
  const setImageFilters = useFiltersContext((state) => state.setImageFilters);
  const { query: params } = useImageQueryParams();
  const wasSearching = useRef(false);

  const read = () => ({
    searching,
    wasSearching: wasSearching.current,
    period,
    savedPeriod: typeof window === 'undefined' ? undefined : readSavedPeriod(),
  });

  // A layout effect, so the write lands before the feed's query subscribes.
  useIsomorphicLayoutEffect(() => {
    const change = searchPeriodChange(read());
    wasSearching.current = searching;
    if (!change) return;
    writeSavedPeriod(change.savedPeriod);
    if (change.write) setImageFilters({ period: change.write });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching]);

  return params.period ? undefined : searchPeriodChange(read())?.write;
}

/** The images feed answered by the semantic search, in the shape the feed renders; `videos` searches the video index. */
export function useSemanticImageFeed(
  input: SemanticImageSearchInput | undefined,
  { videos = false }: { videos?: boolean } = {}
) {
  const options = {
    getNextPageParam: (lastPage: { nextCursor?: number }) => lastPage.nextCursor,
    ...withPlaceholderData({ keepPreviousData: true }),
    // The feed's retry banner and its fall-back to the plain feed drive every attempt.
    retry: 0,
    trpc: { context: { skipBatch: true }, abortOnUnmount: true },
  };
  // Both hooks run on every render; only the one for this feed's index is enabled.
  const imageSearch = trpc.semanticImageSearch.search.useInfiniteQuery(input ?? idleInput, {
    ...options,
    enabled: !!input && !videos,
  });
  const videoSearch = trpc.semanticImageSearch.searchVideos.useInfiniteQuery(input ?? idleInput, {
    ...options,
    enabled: !!input && videos,
  });
  const { data, ...rest } = videos ? videoSearch : imageSearch;

  const { items, loadingPreferences } = useFeedImageItems(data?.pages, {
    isRefetching: rest.isRefetching,
  });

  return {
    ...rest,
    images: items,
    isLoading: rest.isLoading || loadingPreferences,
    correctedQuery: data?.pages[0]?.correctedQuery,
    serverRefusal: pageRefusal(data?.pages[0], rest.isPlaceholderData),
  };
}

// Never sent: the query is off without an input. The upload's id and URL go only to its own procedure.
const idleUploadInput: ImageSearchUploadSearchInput = {
  uploadId: '',
  uploadUrl: '',
  browsingLevel: 0,
  limit: 50,
};

/** The images feed answered by the image dropped to search with (`imageSearchUpload.search`). */
export function useSearchUploadFeed(input: ImageSearchUploadSearchInput | undefined) {
  const { data, ...rest } = trpc.imageSearchUpload.search.useInfiniteQuery(
    input ?? idleUploadInput,
    {
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      enabled: !!input,
      retry: 0,
      // Each upload is searched once: its results are not kept for a later drop to show.
      gcTime: 0,
      trpc: { abortOnUnmount: true },
    }
  );
  const { items, loadingPreferences } = useFeedImageItems(data?.pages, {
    isRefetching: rest.isRefetching,
  });
  return {
    ...rest,
    images: items,
    isLoading: rest.isLoading || loadingPreferences,
    serverRefusal: pageRefusal(data?.pages[0]),
    uploadRefusal: pageUploadRefusal(data?.pages[0]),
  };
}
