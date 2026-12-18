import { Button, Center, Loader, Title } from '@mantine/core';
import { IconMusic, IconSparkles } from '@tabler/icons-react';
import { useMemo, type ReactNode } from 'react';
import clsx from 'clsx';
import { FeedControlsAnchor } from '~/components/Landing/FeedControlsDock';
import { useImageFilters, useImageQueryParams } from '~/components/Image/image.utils';
import ImagesInfinite from '~/components/Image/Infinite/ImagesInfinite';
import { IsClient } from '~/components/IsClient/IsClient';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { MasonryProvider, useMasonryContext } from '~/components/MasonryColumns/MasonryProvider';
import {
  MUSIC_FEED_COLUMN_WIDTH,
  musicFeedColumns,
  songCardHeightForWidth,
} from '~/components/Music/song-card.constants';
import {
  RecentlyPlayedSection,
  RisingSection,
  useSongsInOrder,
} from '~/components/Music/MusicLandingSections';
import { SongListProviders } from '~/components/Music/FeedSongList';
import { MusicFeedFilters } from '~/components/Music/MusicFeedFilters';
import { MusicSpotlightCards } from '~/components/Music/MusicSpotlightCards';
import { openMusicGenerator } from '~/components/Music/open-music-generator';
import { SongCard } from '~/components/Music/SongCard';
import { NoContent } from '~/components/NoContent/NoContent';
import { SemanticSearchError } from '~/components/SemanticSearch/SemanticSearchError';
import { Meta } from '~/components/Meta/Meta';
import { SONG_ROW_HEIGHT, SongRow } from '~/components/Music/SongRow';
import { songTextBright } from '~/components/Music/song-styles';
import { useHiddenMusicSections } from '~/components/Music/useHiddenMusicSections';
import {
  SongViewToggle,
  useSongFeedView,
  type SongFeedView,
} from '~/components/Music/SongViewToggle';
import { TagChipRow } from '~/components/Tags/TagChipRow';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useFiltersContext } from '~/providers/FiltersProvider';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { MusicSort } from '~/server/common/enums';
import type { SearchSongsInput } from '~/server/schema/song-search.schema';
import { SONG_GENRES } from '~/shared/constants/song-genres';
import { MediaType, MetricTimeframe } from '~/shared/utils/prisma/enums';
import { constants } from '~/server/common/constants';
import { trpc } from '~/utils/trpc';

const ALL_MUSIC = 'All music';
const SONG_ROWS = { render: SongRow, height: SONG_ROW_HEIGHT };
// Stands for a `?tags=` the chips cannot show (several tags), so neither All nor a genre lights up.
const UNLISTED_TAGS = 'unlisted';
// The image feed reads at most 200 songs by id at once.
const MAX_SEARCH_RESULTS = 200;

export function MusicFeedPage() {
  const features = useFeatureFlags();
  const { hidden: _hidden, ...filters } = useImageFilters('music');
  const { query, replace } = useImageQueryParams();
  const [view, setView] = useSongFeedView();
  // `!!`: an off flag is absent from FeatureAccess, and `enabled: undefined` reads as enabled.
  const { data: genreTagIds, isLoading } = trpc.image.getSongGenreTags.useQuery(undefined, {
    enabled: !!features.music,
  });

  const tagIds = query.tags ?? [];
  const activeId = tagIds.length > 1 ? UNLISTED_TAGS : tagIds[0];
  const genres = SONG_GENRES.flatMap((genre) => {
    const id = genreTagIds?.[genre];
    return id ? [{ id, label: genre }] : [];
  });
  const listName = genres.find((genre) => genre.id === activeId)?.label ?? ALL_MUSIC;
  const searchText = query.query?.trim();
  const { isShown } = useHiddenMusicSections();
  // Only the list below them: the sections above are one list for everyone.
  const genreChips = (
    <TagChipRow
      items={genres}
      activeId={activeId}
      onSelect={(item) => replace({ tags: item.id === activeId ? [] : [item.id as number] })}
      onClear={() => replace({ tags: [] })}
      loading={isLoading}
      variant="outline"
    />
  );

  return (
    <>
      <Meta
        title="Civitai Music | AI-Generated Songs"
        description="Listen to songs made by the Civitai community"
        canonical="/music"
      />
      {/* The /models page's grid (its card columns), so both pages are one width. */}
      <MasonryProvider columnWidth={constants.cardSizes.model} maxSingleColumnWidth={450}>
        <MasonryContainer>
          <MusicColumns>
            {/* Pencil `JzhET` (1440) and `hiEzh` (390): sections 48px apart, 22px on a phone. */}
            <div className="flex flex-col gap-[22px] sm:gap-12">
              <h1 className="sr-only">Music</h1>
              {searchText ? (
                <IsClient>
                  <SongSearchResults
                    genreChips={genreChips}
                    query={searchText}
                    tagIds={tagIds.length ? tagIds : undefined}
                    view={view}
                    onViewChange={setView}
                  />
                </IsClient>
              ) : (
                <>
                  {/* Client only: Recently played lives in this browser's storage, and the Featured
                    hero's layout depends on the viewport. */}
                  <IsClient>
                    {isShown('featured') && <MusicSpotlightCards />}
                    {isShown('recent') && <RecentlyPlayedSection />}
                    {isShown('rising') && <RisingSection />}
                  </IsClient>
                  <AllMusicSection
                    genreChips={genreChips}
                    tagIds={tagIds.length ? tagIds : undefined}
                    listName={listName}
                    filters={filters}
                    view={view}
                    onViewChange={setView}
                  />
                </>
              )}
            </div>
          </MusicColumns>
        </MasonryContainer>
      </MasonryProvider>
    </>
  );
}

/**
 * Song columns fitted to the container's width (`musicFeedColumns`). With one container column (a
 * phone), the songs keep their own column width.
 */
function MusicColumns({ children }: { children: ReactNode }) {
  const { columnCount, combinedWidth } = useMasonryContext();
  const fit = columnCount > 1 ? musicFeedColumns(combinedWidth) : null;
  return (
    <MasonryProvider
      columnWidth={fit?.width ?? MUSIC_FEED_COLUMN_WIDTH}
      maxColumnCount={fit?.count ?? 7}
      maxSingleColumnWidth={450}
    >
      {children}
    </MasonryProvider>
  );
}

function AllMusicSection({
  genreChips,
  tagIds,
  listName,
  filters,
  view,
  onViewChange,
}: {
  genreChips: ReactNode;
  tagIds?: number[];
  listName: string;
  filters: Omit<ReturnType<typeof useImageFilters>, 'hidden'>;
  view: SongFeedView;
  onViewChange: (view: SongFeedView) => void;
}) {
  const sort = useFiltersContext((state) => state.music.sort);
  const emptyGenre =
    listName !== ALL_MUSIC ? (
      <EmptyGenre genre={listName} allTime={filters.period === MetricTimeframe.AllTime} />
    ) : undefined;
  return (
    <section className="flex flex-col gap-4">
      {genreChips}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Title order={2} className={clsx('text-3xl font-bold', songTextBright)}>
          {listName}
        </Title>
        {/* Pencil `ZYWeT`: one row, also on a phone. */}
        <FeedControlsAnchor className="flex flex-nowrap items-center gap-2">
          <SongViewToggle value={view} onChange={onViewChange} />
          <MusicFeedFilters />
        </FeedControlsAnchor>
      </div>
      <IsClient>
        {sort === MusicSort.MostPlayed ? (
          <SearchedSongs
            input={{
              sort: 'mostPlayed',
              period: filters.period,
              tagIds,
            }}
            name={listName}
            view={view}
            emptyState={emptyGenre ?? <NoContent message="No songs in this period" />}
          />
        ) : (
          <ImagesInfinite
            filterType="music"
            filters={{ ...filters, types: [MediaType.audio] }}
            listItem={view === 'list' ? SONG_ROWS : undefined}
            songListName={listName}
            emptyState={emptyGenre}
            showEof
          />
        )}
      </IsClient>
    </section>
  );
}

// A shorter period can empty a genre that has older songs, so only all time says "yet".
function EmptyGenre({ genre, allTime }: { genre: string; allTime: boolean }) {
  return (
    <NoContent
      py="lg"
      icon={<IconMusic size={80} />}
      title={allTime ? `No ${genre} songs yet` : `No ${genre} songs in this period`}
      message={`Be the first to make one. A song shows up here once its genre is ${genre}.`}
    >
      <Button radius="xl" leftSection={<IconSparkles size={16} />} onClick={openMusicGenerator}>
        Generate music
      </Button>
    </NoContent>
  );
}

/** `?query=` results: rank order, no sort or period. */
function SongSearchResults({
  genreChips,
  query,
  tagIds,
  view,
  onViewChange,
}: {
  genreChips: ReactNode;
  query: string;
  tagIds?: number[];
  view: SongFeedView;
  onViewChange: (view: SongFeedView) => void;
}) {
  const title = `Results for “${query}”`;
  return (
    <section className="flex flex-col gap-4">
      {genreChips}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Title order={2} className={clsx('text-3xl font-bold', songTextBright)}>
          {title}
        </Title>
        <SongViewToggle value={view} onChange={onViewChange} />
      </div>
      <SearchedSongs
        input={{ query, sort: 'relevance', tagIds }}
        name={title}
        view={view}
        emptyState={<NoContent message="No songs match your search" />}
      />
    </section>
  );
}

/** The songs index's ids for `input`, in its order, as a song list that pages on request. */
function SearchedSongs({
  input,
  name,
  view,
  emptyState,
}: {
  input: Partial<Pick<SearchSongsInput, 'query' | 'sort' | 'period' | 'tagIds'>>;
  name: string;
  view: SongFeedView;
  emptyState: ReactNode;
}) {
  const features = useFeatureFlags();
  const { columnWidth } = useMasonryContext();
  const browsingLevel = useBrowsingLevelDebounced();
  const search = trpc.image.searchSongs.useInfiniteQuery(
    { ...input, browsingLevel },
    { enabled: !!features.music, getNextPageParam: (page) => page.nextCursor }
  );
  const ids = useMemo(
    () =>
      [...new Set(search.data?.pages.flatMap((page) => page.ids) ?? [])].slice(
        0,
        MAX_SEARCH_RESULTS
      ),
    [search.data]
  );
  const { songs, isLoading, isError } = useSongsInOrder({
    ids,
    max: ids.length,
    enabled: !!features.music,
  });

  return (
    <>
      {search.error || isError ? (
        <SemanticSearchError error={search.error ?? { message: '' }} />
      ) : search.isLoading || isLoading ? (
        <Center p="xl">
          <Loader />
        </Center>
      ) : !songs.length ? (
        emptyState
      ) : (
        <SongListProviders name={name} songs={songs}>
          {view === 'list' ? (
            <div className="flex flex-col">
              {songs.map((song, index) => (
                <SongRow key={song.id} data={song} index={index} />
              ))}
            </div>
          ) : (
            <div className="flex flex-wrap gap-4">
              {songs.map((song) => (
                <div key={song.id} style={{ width: columnWidth }}>
                  <SongCard data={song} height={songCardHeightForWidth(columnWidth)} />
                </div>
              ))}
            </div>
          )}
        </SongListProviders>
      )}
      {search.hasNextPage && ids.length < MAX_SEARCH_RESULTS && (
        <Center>
          <Button
            variant="light"
            loading={search.isFetchingNextPage}
            onClick={() => search.fetchNextPage()}
          >
            Load more
          </Button>
        </Center>
      )}
    </>
  );
}
