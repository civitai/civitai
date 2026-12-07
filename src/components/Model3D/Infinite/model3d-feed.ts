import { keepPreviousData } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useFeedSearchQuery } from '~/components/Filters/FeedSearchInput';
import { pageRefusal } from '~/components/Search/search-refusal';
import { useDomainColor } from '~/hooks/useDomainColor';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { Model3DSort } from '~/server/schema/model3d.schema';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { Flags } from '~/shared/utils/flags';
import type { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';

/** The text the 3D models feed searches for, or undefined: off, the page has no search box, so a stray `?query=` must not filter it. */
export const model3dSearchText = (searchOn: boolean | undefined, query: string | undefined) =>
  searchOn ? query : undefined;

/** Whether /3d-models answers a search: the one rule the page and its filter bar both read. */
export function useModel3DSearchText() {
  const { semanticModel3DSearch } = useFeatureFlags();
  return model3dSearchText(semanticModel3DSearch, useFeedSearchQuery());
}

/**
 * The level the feed and its search ask for. On the green (SFW) domain the feed defaults to PG
 * only; viewers opt in to PG-13 through the filter. Mirrors `ImagesInfinite`.
 */
export const model3dBrowsingLevel = ({
  browsingLevel,
  domainColor,
  includePG13,
}: {
  browsingLevel: number;
  domainColor: string;
  includePG13: boolean;
}) =>
  domainColor === 'green' && !includePG13
    ? Flags.intersection(browsingLevel, publicBrowsingLevelsFlag)
    : browsingLevel;

export type Model3DFeedInput = {
  sort: Model3DSort;
  period: MetricTimeframe;
  tagIds: number[];
  animated: boolean;
  unrated: boolean;
  includePG13: boolean;
};

/**
 * The /3d-models grid: the semantic search while `?query=` is searched, else the feed. The search
 * ranks by match and filters by tags and level only, so sort, period and the modifiers are the
 * feed's alone (`Model3DFeedFilters` hides them while searching). The feed has no text search, so
 * a failed search is reported, not answered with the unfiltered feed.
 */
export function useQueryModel3Ds(filters: Model3DFeedInput) {
  const searchText = useModel3DSearchText();
  const browsingLevel = model3dBrowsingLevel({
    browsingLevel: useBrowsingLevelDebounced(),
    domainColor: useDomainColor(),
    includePG13: filters.includePG13,
  });
  const tagIds = filters.tagIds.length ? filters.tagIds : undefined;

  const search = trpc.semanticModel3DSearch.search.useInfiniteQuery(
    { query: searchText ?? '', tagIds, browsingLevel },
    {
      getNextPageParam: (last) => last.nextCursor,
      placeholderData: keepPreviousData,
      enabled: !!searchText,
      retry: false,
    }
  );
  const feed = trpc.model3d.getInfinite.useInfiniteQuery(
    {
      limit: 50,
      sort: filters.sort,
      period: filters.period,
      tagIds,
      animated: filters.animated || undefined,
      unrated: filters.unrated || undefined,
      browsingLevel,
    },
    {
      getNextPageParam: (last) => last.nextCursor,
      placeholderData: keepPreviousData,
      enabled: !searchText,
    }
  );
  const { data, isLoading, isFetching, isRefetching, hasNextPage, fetchNextPage } = searchText
    ? search
    : feed;
  const items = useMemo(() => data?.pages.flatMap((p) => p.items) ?? [], [data?.pages]);

  return {
    items,
    isLoading,
    isFetching,
    isRefetching,
    hasNextPage,
    fetchNextPage,
    searchFailed: !!searchText && search.isError,
    serverRefusal: searchText
      ? pageRefusal(search.data?.pages[0], search.isPlaceholderData)
      : undefined,
  };
}
