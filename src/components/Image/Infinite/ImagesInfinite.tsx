import { useRouter } from 'next/router';
import { Button, Center, Group, Loader, LoadingOverlay, Text } from '@mantine/core';
import { spellcheckFor, useSearchAsTyped } from '~/components/Search/useSearchAsTyped';
import { getQueryKey } from '@trpc/react-query';
import { MediaType, MetricTimeframe } from '~/shared/utils/prisma/enums';
import { isEqual } from 'lodash-es';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFeedBrowsingLevel } from '~/components/BrowsingLevel/useFeedBrowsingLevel';
import type { GetInfiniteImagesInput } from '~/server/schema/image.schema';
import { useIsomorphicLayoutEffect } from '~/hooks/useIsomorphicLayoutEffect';
import { useResizeObserver } from '~/hooks/useResizeObserver';
import { useScrollToTopOnChange } from '~/hooks/useScrollToTopOnChange';
import { EndOfFeed } from '~/components/EndOfFeed/EndOfFeed';
import { SearchRetryBanner } from '~/components/EndOfFeed/SearchRetryBanner';
import { FeedWrapper } from '~/components/Feed/FeedWrapper';
import type { ImagesQueryParamSchema } from '~/components/Image/image.utils';
import { useImageFilters, useQueryImages } from '~/components/Image/image.utils';
import { ImagesCardMemoized } from '~/components/Image/Infinite/ImagesCard';
import { adjustImagesCardHeight } from '~/components/Image/Infinite/images-card-footer';
import type { ImagesContextState } from '~/components/Image/Providers/ImagesProvider';
import { ImagesProvider } from '~/components/Image/Providers/ImagesProvider';
import { InViewLoader } from '~/components/InView/InViewLoader';
import type { MasonryRenderItemProps } from '~/components/MasonryColumns/masonry.types';
import { getImagesSpanMaxHeight } from '~/components/Image/Infinite/images-span';
import { MasonryColumnsVirtual } from '~/components/MasonryColumns/MasonryColumnsVirtual';
import { MASONRY_GAP } from '~/components/MasonryColumns/masonry.utils';
import { VirtualList } from '~/components/MasonryColumns/VirtualList';
import { SONG_CARD_TEXT_HEIGHT, SONG_COVER_RATIO } from '~/components/Music/song-card.constants';
import { FeedSongsProvider, SongListNameProvider } from '~/components/Music/FeedSongList';
import { useShowGalleryCreators } from '~/providers/BrowserSettingsProvider';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { setRefusedHot } from '~/components/Filters/refused-hot.store';
import { ImageSort } from '~/server/common/enums';
import { NoContent } from '~/components/NoContent/NoContent';
import type { ImageFeedSearchSort } from '~/components/Image/Infinite/image-feed-search';
import {
  parseExcludeOwn,
  searchModelVersionIds,
  parsePrefer,
  parseSteerText,
  toSearchUploadSearchInput,
  toSemanticImageSearchInput,
} from '~/components/Image/Infinite/image-feed-search';
import { SearchRefusalNotice } from '~/components/Search/SearchRefusalNotice';
import { useSearchRefusal } from '~/components/Search/useSearchRefusal';
import { shownRefusalOf, type SearchRefusal } from '~/components/Search/search-refusal';
import { ImageFeedSearchSummary } from '~/components/Image/Infinite/ImageFeedSearchSummary';
import { MoreLikeThisPrefer } from '~/components/Image/Infinite/MoreLikeThisPrefer';
import { MoreLikeThisText } from '~/components/Image/Infinite/MoreLikeThisText';
import {
  useImageFeedSearchQuery,
  useImageFeedSearchSort,
  useImageFeedSimilarTo,
  useSearchPeriod,
  useSearchUploadFeed,
  useSemanticImageFeed,
} from '~/components/Image/Infinite/useImageFeedSearch';
import type { SearchUpload } from '~/components/Search/ImageSearchUpload/search-upload.store';
import {
  clearSearchUpload,
  searchUploadErrorKind,
} from '~/components/Search/ImageSearchUpload/search-upload.store';
import { useSearchUpload } from '~/components/Search/ImageSearchUpload/useSearchUpload';
import type { ImageGetInfinite } from '~/types/router';
import { removeEmpty } from '~/utils/object-helpers';
import { queryClient, trpc } from '~/utils/trpc';
import { backoffDelay } from '~/utils/backoff';

const SONG_CARD_COVER = { width: 1000, height: 1000 * SONG_COVER_RATIO };
// `MasonryColumnsVirtual` draws a lone column up to `max-w-[450px]` but sizes its items at the
// column width.
const SINGLE_COLUMN_MAX_WIDTH = 450;

/** At the drawn width when the feed has one column, so the cover keeps its ratio. */
function songCardHeight(args: { width: number; height: number }, feedWidth: number) {
  const singleColumn = feedWidth > 0 && feedWidth < args.width * 2 + MASONRY_GAP;
  const coverHeight = singleColumn
    ? Math.min(feedWidth, SINGLE_COLUMN_MAX_WIDTH) * SONG_COVER_RATIO
    : args.height;
  return coverHeight + SONG_CARD_TEXT_HEIGHT;
}

/** Renders `children` with the feed's width, 0 until it is measured (before paint on the client). */
function FeedWidth({ children }: { children: (width: number) => ReactNode }) {
  const [width, setWidth] = useState(0);
  const ref = useResizeObserver<HTMLDivElement>((entry) => setWidth(entry.contentRect.width));
  useIsomorphicLayoutEffect(() => setWidth(ref.current?.clientWidth ?? 0), []);
  return <div ref={ref}>{children(width)}</div>;
}
// Stable, so a feed without the music flag reads no covers and re-renders nothing for them.
const NO_IMAGES: ImageGetInfinite = [];
const SEARCH_RETRY_MAX_ATTEMPTS = 10;
const SEARCH_RETRY_MAX_DELAY_MS = 60_000;
const SEARCH_RETRY_BASE_DELAY_MS = 2000;
// Slow-fetch thresholds. Bad pods in production can leave a request hanging
// for tens of seconds before failing, so we show a "taking a while" banner
// after SLOW_THRESHOLD_MS and abort at ABORT_THRESHOLD_MS to force a retry.
const SEARCH_SLOW_THRESHOLD_MS = 3_000;
const SEARCH_ABORT_THRESHOLD_MS = 8_000;

type ImagesInfiniteProps = {
  withTags?: boolean;
  /**
   * `ImagesQueryParamSchema` is the URL-param shape, and a couple of API filters are
   * not URL-serialisable — an array of objects has no query-string form. They are named
   * here rather than added to that schema, and rather than smuggled past the prop with
   * a spread, which is how this call site used to typecheck: a spread defeats excess
   * property checking, so a misspelled key silently sent nothing.
   */
  filters?: ImagesQueryParamSchema & Partial<Pick<GetInfiniteImagesInput, 'hubExcludedSources'>>;
  showEof?: boolean;
  renderItem?: React.ComponentType<MasonryRenderItemProps<ImageGetInfinite[number]>>;
  /** Draw the items as a virtualized list of fixed-height rows instead of the masonry grid. */
  listItem?: {
    render: React.ComponentType<{ data: ImageGetInfinite[number]; index: number }>;
    height: number;
  };
  /** What Up next calls the list a song in this feed plays from. */
  songListName?: string;
  filterType?: 'images' | 'videos' | 'music';
  showAds?: boolean;
  showEmptyCta?: boolean;
  emptyMessage?: string;
  /** Shown instead of the default empty state when the feed has nothing and no search is active. */
  emptyState?: ReactNode;
  disableStoreFilters?: boolean;
  /** Let a 16:9-or-wider image cover two columns (still needs the flag). Off unless a page asks. */
  landscapeSpan?: boolean;
  creatorAttribution?: boolean;
  /**
   * The feed heads its page, so its first row loads first. See `MasonryColumnsVirtual`. Off
   * unless a page asks; not for search results.
   */
  firstRowPriority?: boolean;
  hideHatTurf?: boolean;
  /** Answer a `?query=` from the semantic search (Search v3, behind `feedSearch`). */
  searchable?: boolean;
  /** Shown ahead of the feed's own items, deduped by id, while no search is active. */
  pinned?: { images: ImageGetInfinite; header?: ReactNode };
} & Pick<ImagesContextState, 'collectionId' | 'judgeInfo' | 'judgingCategories'>;

export default function ImagesInfinite(props: ImagesInfiniteProps) {
  return (
    <FeedWrapper>
      <ImagesInfiniteContent {...props} />
    </FeedWrapper>
  );
}

export function ImagesInfiniteContent(props: ImagesInfiniteProps) {
  return props.searchable ? <SearchableImagesFeed {...props} /> : <ImagesFeed {...props} />;
}

// Only a feed that can be searched pays for the flag lookup and the query checks.
function SearchableImagesFeed(props: ImagesInfiniteProps) {
  const query = useImageFeedSearchQuery();
  const similarTo = useImageFeedSimilarTo();
  const { sort } = useImageFeedSearchSort();
  // A ?query= can arrive by link or redirect, past the search bar's own checks.
  const { refusal } = useSearchRefusal(query, 'images_semantic', 'semantic');
  // A feed with its own filters (a profile tab) keeps its period: the saved one is the images feed's.
  const upload = useFeedSearchUpload(query, similarTo);
  const period = useSearchPeriod(
    !props.disableStoreFilters && (!!query || !!similarTo || !!upload)
  );
  return <ImagesFeed {...props} feedSearch={{ query, similarTo, sort, refusal, period, upload }} />;
}

/**
 * The image dropped on the search bar, on the `/images` page only: the profile, collection and
 * model feeds that share this component ignore it. A new query or "more like this" clears it.
 */
function useFeedSearchUpload(query: string | undefined, similarTo: number | undefined) {
  const { pathname } = useRouter();
  const features = useFeatureFlags();
  const upload = useSearchUpload();
  const search = query || similarTo ? `${query ?? ''}|${similarTo ?? ''}` : undefined;
  // Starts empty, so a feed that opens on a search (a query submitted from another page) clears it too.
  const lastSearch = useRef<string | undefined>(undefined);
  useEffect(() => {
    // Only a change TO a search: the drop itself navigates away from one.
    if (search && search !== lastSearch.current) clearSearchUpload();
    lastSearch.current = search;
  }, [search]);
  return pathname === '/images' && features.imageSearchUpload ? upload ?? undefined : undefined;
}

type FeedSearch = {
  query?: string;
  /** "More like this": the image to match while no query is set. */
  similarTo?: number;
  sort?: ImageFeedSearchSort;
  refusal?: SearchRefusal;
  /** The saved feed period while `useSearchPeriod` is still writing it. */
  period?: MetricTimeframe;
  /** The image dropped to search with: in place of a query or `similarTo` while set. */
  upload?: SearchUpload;
};

function ImagesFeed({
  withTags,
  filters: filterOverrides = {},
  showEof = false,
  renderItem: MasonryItem,
  listItem,
  songListName,
  filterType = 'images',
  showAds,
  showEmptyCta,
  emptyMessage,
  emptyState,
  disableStoreFilters = false,
  landscapeSpan,
  creatorAttribution = false,
  firstRowPriority,
  searchable: _searchable,
  pinned,
  feedSearch,
  ...imageProviderProps
}: ImagesInfiniteProps & { feedSearch?: FeedSearch }) {
  const features = useFeatureFlags();
  const showGalleryCreators = useShowGalleryCreators();
  const showCreator = creatorAttribution && showGalleryCreators && !MasonryItem && !listItem;
  const isSongCard = (data: ImageGetInfinite[number]) =>
    !MasonryItem && !!features.music && data.type === MediaType.audio;
  const imageFilters = useImageFilters(filterType);
  const {
    query: rawSearchQuery,
    similarTo: _similarTo,
    ...computedFilters
  } = removeEmpty({
    ...(disableStoreFilters
      ? filterOverrides
      : {
          ...imageFilters,
          ...(feedSearch?.period && { period: feedSearch.period }),
          ...filterOverrides,
        }),
    withTags,
  });
  const upload = feedSearch?.upload;
  const refusal = rawSearchQuery && !upload ? feedSearch?.refusal : undefined;
  const searchQuery = rawSearchQuery && !refusal && !upload ? feedSearch?.query : undefined;
  const similarTo = rawSearchQuery || upload ? undefined : feedSearch?.similarTo;
  // Stabilize identity so effects/query keys only fire on real content change.
  const filtersRef = useRef(computedFilters);
  if (!isEqual(filtersRef.current, computedFilters)) filtersRef.current = computedFilters;
  const filters = filtersRef.current;
  showEof = showEof && filters.period !== MetricTimeframe.AllTime;
  const infiniteQueryKey = useMemo(() => getQueryKey(trpc.image.getInfinite), []);
  const searchQueryKey = useMemo(() => getQueryKey(trpc.semanticImageSearch.search), []);

  // Read from merged `filters` (not just the Zustand store) so callers that
  // pass `filterOverrides` via URL params (Collection, UserMediaInfinite)
  // still drive the cap correctly.
  const browsingLevel = useFeedBrowsingLevel(filters.includePG13);
  const routeQuery = useRouter().query;
  const excludeOwn = parseExcludeOwn(routeQuery.excludeOwn);
  const steerText = features.moreLikeThisText && similarTo;
  const steer = steerText ? parseSteerText(routeQuery.steer) : undefined;
  const steerNot = steerText ? parseSteerText(routeQuery.steerNot) : undefined;
  // Prefer is not applied to a steered search, so it is not sent or shown as on.
  const preferTagId =
    features.moreLikeThisSteer && similarTo && !steer && !steerNot
      ? parsePrefer(routeQuery.prefer)
      : undefined;
  const rawModelVersionIds = features.imageSearchResources ? routeQuery.modelVersionIds : undefined;
  const feedVersionId = features.imageSearchResources ? filters.modelVersionId : undefined;
  const modelVersionIds = useMemo(
    () => searchModelVersionIds(rawModelVersionIds, feedVersionId),
    // The raw param re-renders as a new array; its content decides.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [String(rawModelVersionIds ?? ''), feedVersionId]
  );
  const { asTyped } = useSearchAsTyped(searchQuery);
  const searchInput = useMemo(
    () =>
      searchQuery || similarTo
        ? {
            ...toSemanticImageSearchInput({
              query: searchQuery,
              imageId: similarTo,
              filters,
              browsingLevel,
              sort: feedSearch?.sort,
              excludeOwn,
              preferTagId,
              steer,
              steerNot,
              modelVersionIds,
            }),
            ...spellcheckFor(asTyped && !!searchQuery),
          }
        : undefined,
    [
      searchQuery,
      similarTo,
      filters,
      browsingLevel,
      feedSearch?.sort,
      excludeOwn,
      preferTagId,
      steer,
      steerNot,
      modelVersionIds,
      asTyped,
    ]
  );
  const search = useSemanticImageFeed(
    searchInput && showCreator ? { ...searchInput, includeProfilePictures: true } : searchInput,
    {
      videos: filterType === 'videos' && !!features.semanticVideoSearch,
    }
  );
  const uploadReady = upload?.step === 'ready' ? upload : undefined;
  const uploadInput = useMemo(
    () =>
      uploadReady &&
      toSearchUploadSearchInput(uploadReady, { filters, browsingLevel, modelVersionIds }),
    [uploadReady, filters, browsingLevel, modelVersionIds]
  );
  const uploadSearch = useSearchUploadFeed(uploadInput);
  // Uploading or being checked: the feed waits for it rather than showing the plain feed.
  const uploadPending = upload?.step === 'uploading' || upload?.step === 'checking';
  const uploadErrorKind =
    upload?.step === 'error'
      ? upload.error
      : uploadInput && uploadSearch.isError
      ? searchUploadErrorKind(uploadSearch.error)
      : uploadInput && uploadSearch.serverRefusal
      ? 'refused'
      : undefined;
  // Only a refused search page carries a reason; a refused scan never reaches the search.
  const uploadRefusal =
    upload?.step === 'ready' && uploadErrorKind === 'refused' && !uploadSearch.isError
      ? uploadSearch.uploadRefusal
      : undefined;
  useScrollToTopOnChange(
    (searchInput && JSON.stringify(searchInput)) || (uploadInput && JSON.stringify(uploadInput))
  );
  // A search that fails falls back to the plain feed with a banner, never an empty page.
  const searchFailed = !!searchInput && search.isError;
  // "More like this" from an image it can't search answers NOT_FOUND: say so, rather than outage.
  const similarUnavailable =
    searchFailed && !!searchInput?.imageId && search.error?.data?.code === 'NOT_FOUND';
  // An upload that failed falls back to the plain feed too, its message under the chip.
  const searchingUpload = !!upload && !uploadErrorKind;
  const searching = (!!searchInput && !searchFailed) || searchingUpload;
  const feed = useQueryImages(
    {
      ...filters,
      browsingLevel,
      include: showCreator ? ['cosmetics', 'profilePictures'] : ['cosmetics'],
    },
    { keepPreviousData: true, enabled: !searching && !refusal }
  );
  const { debugRetryActive, debugDelayMs } = feed;
  const firstPage = feed.data?.pages[0];
  const refusedHot =
    !searching &&
    filters.sort === ImageSort.Hot &&
    !!firstPage &&
    'servedSort' in firstPage &&
    !!firstPage.servedSort;
  useEffect(() => {
    setRefusedHot(refusedHot);
    return () => setRefusedHot(false);
  }, [refusedHot]);
  const source = searchingUpload ? uploadSearch : searching ? search : feed;
  const { images, fetchNextPage, refetch, hasNextPage, isRefetching, isError } = source;
  const isFetching = source.isFetching || (searchingUpload && uploadPending);
  const pinnedImages = !searching && pinned?.images.length ? pinned.images : undefined;
  const shownImages = useMemo(() => {
    if (!pinnedImages) return images;
    const pinnedIds = new Set(pinnedImages.map((image) => image.id));
    return [...pinnedImages, ...images.filter((image) => !pinnedIds.has(image.id))];
  }, [pinnedImages, images]);

  //#region [abort orphaned in-flight feed requests on filter change]
  // When filters change, the previous useInfiniteQuery observer
  // unsubscribes and a new one subscribes under the new key. Any request
  // already in flight for the old key keeps running server-side and holds a
  // heavy-image bulkhead slot (see request-bulkhead.ts + heavyProcedure in
  // src/server/trpc.ts) until it completes. Rapid filter changes stack these
  // orphans and produce TOO_MANY_REQUESTS on subsequent users. Cancelling
  // orphaned (observer-less) in-flight queries fires the AbortSignal that
  // tRPC plumbs into the handler ctx, freeing the slot immediately.
  useEffect(() => {
    // Each typed query is a new search key too; an abandoned one is cancelled the same way.
    for (const queryKey of [infiniteQueryKey, searchQueryKey])
      queryClient.cancelQueries({
        queryKey,
        predicate: (q) => q.getObserversCount() === 0 && q.state.fetchStatus === 'fetching',
      });
  }, [filters, browsingLevel, searchInput, infiniteQueryKey, searchQueryKey]);
  //#endregion

  //#region [search retry] — any backend failure (Meili, API, network)
  const [retryAttempt, setRetryAttempt] = useState(0);
  const imagesCount = images.length;
  const prevImagesCount = useRef(imagesCount);

  // Reset retry attempt counter whenever new items successfully load.
  useEffect(() => {
    if (imagesCount > prevImagesCount.current) {
      prevImagesCount.current = imagesCount;
      if (retryAttempt !== 0) setRetryAttempt(0);
    } else {
      prevImagesCount.current = imagesCount;
    }
  }, [imagesCount, retryAttempt]);

  // Reset retry state when filters change (new query = fresh slate).
  useEffect(() => {
    setRetryAttempt(0);
  }, [filters, browsingLevel]);
  //#endregion

  //#region [slow fetch] — bad pods hang; show banner at 5s, abort at 15s
  const [isSlow, setIsSlow] = useState(false);

  // Depend on retryAttempt so every retry restarts the slow timer even when
  // isFetching doesn't visibly transition through false (cancel + refetch in
  // quick succession can collapse into a single `true` state from React's
  // perspective, leaving the effect stale).
  useEffect(() => {
    // A cold semantic search legitimately takes several seconds; aborting it would only start it over.
    if (!isFetching || searching) {
      setIsSlow(false);
      return;
    }
    setIsSlow(false);
    const t = setTimeout(() => setIsSlow(true), SEARCH_SLOW_THRESHOLD_MS);
    return () => clearTimeout(t);
  }, [isFetching, retryAttempt, searching]);
  //#endregion

  const handleRetry = useCallback(async () => {
    const wasSlow = isSlow;
    if (wasSlow) setIsSlow(false);
    // After exhaustion, manual retry resets the attempt counter for a fresh cycle.
    setRetryAttempt((prev) => (prev >= SEARCH_RETRY_MAX_ATTEMPTS ? 0 : prev + 1));
    // In debug mode we deliberately skip the real fetch so the retry UI can
    // cycle faithfully — otherwise real fetches succeed, more images load,
    // and the retry counter resets every cycle.
    if (debugRetryActive) return;
    // Slow-fetch path: await cancel BEFORE firing the replacement fetch.
    // Without await, React Query can queue the new fetch behind the in-flight
    // one instead of aborting it, so both end up running to completion.
    // cancelQueries also does NOT surface as an error, so we have to kick the
    // replacement fetch off ourselves.
    if (wasSlow) {
      await queryClient.cancelQueries({ queryKey: infiniteQueryKey });
    }
    // Use refetch when there are no pages yet (initial-load failure);
    // fetchNextPage retries the next page when prior pages already succeeded.
    if (imagesCount === 0) refetch();
    else fetchNextPage();
  }, [fetchNextPage, refetch, debugRetryActive, imagesCount, isSlow, infiniteQueryKey]);

  const isRetrying = isError || debugRetryActive || isSlow;
  const baseDelay = debugRetryActive ? debugDelayMs : SEARCH_RETRY_BASE_DELAY_MS;
  const retryDelay = isSlow
    ? SEARCH_ABORT_THRESHOLD_MS - SEARCH_SLOW_THRESHOLD_MS
    : isError || debugRetryActive
    ? backoffDelay(retryAttempt, { baseMs: baseDelay, maxMs: SEARCH_RETRY_MAX_DELAY_MS })
    : 0;

  // In debug mode we block real fetches so isFetching never toggles — treat it
  // as countdown-active always. For real errors, the countdown pauses while a
  // retry request is in flight so we don't queue up concurrent duplicates.
  // When slow, we force the countdown on so the abort timer displays.
  const countdownActive = debugRetryActive || !isFetching || isSlow;

  const retryBanner = (
    <SearchRetryBanner
      delayMs={retryDelay}
      attempt={retryAttempt + 1}
      maxAttempts={SEARCH_RETRY_MAX_ATTEMPTS}
      onRetry={handleRetry}
      debugMode={debugRetryActive}
      countdownActive={countdownActive}
      isInitialLoad={imagesCount === 0}
      slow={isSlow}
      noun={
        computedFilters.types?.length === 1 && computedFilters.types[0] === MediaType.audio
          ? 'songs'
          : undefined
      }
    />
  );

  const shown = shownRefusalOf(refusal, search.error, search.serverRefusal);
  if (shown) return <SearchRefusalNotice {...shown} />;

  const masonry = (feedWidth: number) => (
    <MasonryColumnsVirtual
      data={shownImages}
      imageDimensions={(data) => {
        if (isSongCard(data)) return SONG_CARD_COVER;
        const width = data?.width ? data.width : 450;
        const height = data?.height ? data.height : 450;
        return { width, height };
      }}
      adjustHeight={(args, data) =>
        isSongCard(data)
          ? songCardHeight(args, feedWidth)
          : adjustImagesCardHeight(args, !!MasonryItem)
      }
      maxItemHeight={600}
      render={MasonryItem ?? ImagesCardMemoized}
      itemId={(data) => data.id}
      withAds={showAds}
      spanLandscapeMaxHeight={getImagesSpanMaxHeight({
        optedIn: landscapeSpan,
        flagOn: features.masonryLandscapeSpan,
        customCard: !!MasonryItem,
      })}
      hasMore={hasNextPage && !isRetrying}
      firstRowPriority={firstRowPriority && !searchQuery && !similarTo && !upload}
      // A single column's songs are sized at its drawn width, which the masonry does not track.
      singleColumnRelayoutKey={
        feedWidth > 0 && shownImages.some(isSongCard) ? Math.round(feedWidth) : undefined
      }
    />
  );

  return (
    <>
      {!searching && pinned?.header}
      {upload && (
        <ImageFeedSearchSummary
          query=""
          upload={upload}
          uploadError={uploadErrorKind}
          uploadRefusal={uploadRefusal}
          filters={filters}
          failed={false}
          onRetry={() => uploadSearch.refetch()}
        />
      )}
      {searchInput && (
        <ImageFeedSearchSummary
          query={searchInput.query ?? ''}
          similarTo={searchInput.imageId}
          preferRow={
            searchInput.imageId &&
            (features.moreLikeThisSteer || features.moreLikeThisText) && (
              <div className="flex flex-col gap-2">
                {features.moreLikeThisText && (
                  <MoreLikeThisText
                    steer={searchInput.steerText}
                    steerNot={searchInput.steerNotText}
                  />
                )}
                {features.moreLikeThisSteer && (
                  <MoreLikeThisPrefer
                    imageId={searchInput.imageId}
                    preferTagId={searchInput.preferTagIds?.[0]}
                    disabled={!!(searchInput.steerText || searchInput.steerNotText)}
                  />
                )}
              </div>
            )
          }
          correctedQuery={searching ? search.correctedQuery : undefined}
          filters={filters}
          failed={searchFailed}
          unavailable={similarUnavailable}
          onRetry={() => search.refetch()}
        />
      )}
      {!shownImages.length && isFetching && !isRetrying ? (
        <Center p="xl">
          <Loader />
        </Center>
      ) : !shownImages.length && isRetrying ? (
        retryBanner
      ) : !!shownImages.length || hasNextPage ? (
        <div style={{ position: 'relative' }}>
          <LoadingOverlay visible={isRefetching ?? false} zIndex={9} />

          <SongListNameProvider name={songListName}>
            <FeedSongsProvider images={features.music ? shownImages : NO_IMAGES}>
              <ImagesProvider
                images={shownImages}
                {...imageProviderProps}
                showCreator={showCreator}
              >
                {listItem ? (
                  <VirtualList
                    data={shownImages}
                    itemHeight={listItem.height}
                    itemId={(image) => image.id}
                    render={listItem.render}
                  />
                ) : features.music ? (
                  <FeedWidth>{masonry}</FeedWidth>
                ) : (
                  masonry(0)
                )}
              </ImagesProvider>
            </FeedSongsProvider>
          </SongListNameProvider>
          {isRetrying ? (
            retryBanner
          ) : hasNextPage ? (
            <InViewLoader
              loadFn={fetchNextPage}
              loadCondition={!isFetching}
              // Forces a re-render whenever the amount of images fetched changes. Forces load-more if available.
              style={{ gridColumn: '1/-1' }}
            >
              <Center p="xl" style={{ height: 36 }} mt="md">
                <Loader />
              </Center>
            </InViewLoader>
          ) : null}
          {!hasNextPage && !isRetrying && searching && (
            <Text c="dimmed" ta="center" size="sm" py="xl">
              That&rsquo;s every match. Try other words, or clear the search to see the whole feed.
            </Text>
          )}
          {!hasNextPage && !isRetrying && showEof && !searching && <EndOfFeed />}
        </div>
      ) : emptyState && !searching ? (
        emptyState
      ) : (
        <NoContent
          py="lg"
          message={
            searching
              ? 'No images match this search. Try other words, or remove a filter.'
              : emptyMessage
          }
        >
          {showEmptyCta && !searching && (
            <Group>
              <Link href="/posts/create">
                <Button variant="default" radius="xl">
                  Post Media
                </Button>
              </Link>
              <Link href="/generate">
                <Button radius="xl">Generate</Button>
              </Link>
            </Group>
          )}
        </NoContent>
      )}
    </>
  );
}
