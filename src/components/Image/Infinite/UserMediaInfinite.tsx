import type { SegmentedControlProps } from '@mantine/core';
import { Box, Center, Chip, Group, Loader, SegmentedControl, Stack } from '@mantine/core';
import type { ReviewReactions } from '~/shared/utils/prisma/enums';
import { MediaType, MetricTimeframe } from '~/shared/utils/prisma/enums';
import { useRouter } from 'next/router';
import clsx from 'clsx';
import React, { useState } from 'react';
import { NotFound } from '~/components/AppLayout/NotFound';
import { SortFilter } from '~/components/Filters';
import { resolveFeedSort } from '~/components/Filters/sort-availability';
import { useSortAvailability } from '~/components/Filters/useSortAvailability';
import { FeedContentToggle } from '~/components/FeedContentToggle/FeedContentToggle';
import type { MediaFilterKey } from '~/components/Image/Filters/media-filter-keys';
import { MediaFiltersDropdown } from '~/components/Image/Filters/MediaFiltersDropdown';
import type { ImageSections } from '~/components/Image/image.utils';
import { useImageQueryParams } from '~/components/Image/image.utils';
import ImagesInfinite from '~/components/Image/Infinite/ImagesInfinite';
import {
  OwnScanFailuresSummary,
  useOwnScanFailures,
} from '~/components/Image/Infinite/OwnScanFailures';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import {
  PROFILE_SONG_SIDE_PADDING,
  profileSongColumnWidth,
} from '~/components/Music/song-card.constants';
import { songTextDimmed } from '~/components/Music/song-styles';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { NoContent } from '~/components/NoContent/NoContent';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useIsomorphicLayoutEffect } from '~/hooks/useIsomorphicLayoutEffect';
import { useResizeObserver } from '~/hooks/useResizeObserver';
import { constants } from '~/server/common/constants';
import { ImageSort } from '~/server/common/enums';
import { isViewer } from '~/utils/is-viewer';
import { titleCase } from '~/utils/string-helpers';
import { trpc } from '~/utils/trpc';
import { jumpToEmptyMessage } from '~/shared/utils/jump-to-month';
import classes from './UserMediaInfinite.module.css';

const availableReactions = Object.keys(constants.availableReactions) as ReviewReactions[];

// Module constant, not an inline literal. It is a dep of `excluded`'s useMemo in
// MediaFiltersDropdown, which feeds `shows`, which this PR made a dep of
// `handleClear` — so a fresh array each render un-memoises `handleClear`,
// `showResources` and `showModerator`. `HubFeedFilters` already hoists its own
// for the same reason.
const PROFILE_EXCLUDED_FILTERS: MediaFilterKey[] = ['notPublished'];

const MY_REACTIONS = 'My Reactions';

export function UserMediaInfinite({ type = MediaType.image }: { type: MediaType }) {
  const currentUser = useCurrentUser();

  const {
    replace,
    query: {
      period = MetricTimeframe.AllTime,
      sort: requestedSort = ImageSort.Newest,
      username = '',
      reactions,
      types = [type],
      withMeta = false,
      followed = undefined,
      fromPlatform = false,
      baseModels = undefined,
      tools = [],
      techniques = [],
      requiringMeta = false,
      notPublished = undefined,
      scheduled = undefined,
      ...query
    },
  } = useImageQueryParams();
  const availability = useSortAvailability();
  // The same sort every other image feed runs on: one this viewer may not have is
  // served as Most Reactions, and the menu label and the query both read it. The
  // URL keeps what was asked for.
  const sort = resolveFeedSort(
    { type: type === MediaType.video ? 'videos' : 'images', value: requestedSort },
    availability
  );

  // By the name as stored, not the slugified `username` param: some older usernames hold
  // characters the slug strips, and their slug names no account.
  const profileUsername = (useRouter().query.username as string) ?? '';
  const { data: user, isLoading: userLoading } = trpc.userProfile.get.useQuery(
    { username: profileUsername },
    { enabled: !!profileUsername && profileUsername !== constants.system.user.username }
  );

  const { data: overview } = trpc.userProfile.overview.useQuery(
    { username: profileUsername },
    { enabled: !!profileUsername && type === MediaType.audio }
  );

  const isAudio = type === MediaType.audio;
  const [tabWidth, setTabWidth] = useState(0);
  const tabRef = useResizeObserver<HTMLDivElement>((entry) => {
    if (isAudio) setTabWidth(entry.contentRect.width);
  });
  // Before paint, so the first layout is not drawn at the minimum column width.
  useIsomorphicLayoutEffect(() => {
    if (isAudio) setTabWidth(tabRef.current?.clientWidth ?? 0);
  }, [isAudio]);

  const isSameUser = isViewer(currentUser, user?.id);
  const isModerator = currentUser?.isModerator ?? false;
  const viewingReactions = isSameUser && query.section === 'reactions';
  const scanFailures = useOwnScanFailures({
    type,
    notPublished,
    enabled: isSameUser && !viewingReactions,
  });

  // currently not showing any content if the username is undefined
  if (!profileUsername) return <NotFound />;

  const section: ImageSections = viewingReactions ? 'reactions' : ownMediaSection(type);

  const isVideo = type === 'video';
  const jumpToEmpty = viewingReactions ? undefined : jumpToEmptyMessage(query.jumpTo, sort);
  const columnWidth = isAudio
    ? profileSongColumnWidth(tabWidth - 2 * PROFILE_SONG_SIDE_PADDING)
    : constants.cardSizes.image;

  return (
    <Box mt="md" ref={tabRef}>
      <MasonryProvider columnWidth={columnWidth} maxColumnCount={7} maxSingleColumnWidth={450}>
        <MasonryContainer
          p={0}
          {...(isAudio && { px: PROFILE_SONG_SIDE_PADDING })}
          columnWidth={columnWidth}
        >
          <Stack gap="xs">
            <Group gap={8} justify="space-between">
              <Group gap={8}>
                {isAudio && overview && (
                  // Pencil `nYcQM`.
                  <span className={clsx('text-[13px]', songTextDimmed)}>
                    {overview.audioCount} {overview.audioCount === 1 ? 'song' : 'songs'}
                  </span>
                )}
                {isSameUser && (
                  <ContentToggle
                    size="xs"
                    value={section}
                    type={type}
                    // Clears `notPublished` on the way into Reactions. `replace`
                    // merges, and the Draft toggle hides itself there — so for a
                    // moderator, whose grant needs no creator scope, the tab
                    // silently became "unpublished images I reacted to" with the
                    // only control that could undo it no longer on screen.
                    onChange={(section) =>
                      replace(
                        section === 'reactions' ? { section, notPublished: undefined } : { section }
                      )
                    }
                  />
                )}
                {/* Drafts are the creator's own unpublished work, so the toggle
                    belongs to whoever may see it: the creator on their own
                    profile, and a moderator on anyone's. The server decides that
                    independently in `canRequestUnpublished` — this only decides
                    whether to offer the control. Hidden under Reactions, which is
                    a view of other people's posts. */}
                {(isSameUser || isModerator) && !viewingReactions && (
                  <FeedContentToggle
                    size="xs"
                    value={notPublished ? 'draft' : 'published'}
                    onChange={(value) =>
                      replace({ notPublished: value === 'draft' ? true : undefined })
                    }
                  />
                )}
                {viewingReactions && (
                  <Chip.Group
                    value={reactions ?? []}
                    onChange={(reactions) => replace({ reactions: reactions as ReviewReactions[] })}
                    multiple
                  >
                    <Group gap={4} wrap="nowrap" className={classes.chipGroup}>
                      {availableReactions.map((reaction, index) => (
                        <Chip
                          key={index}
                          value={reaction}
                          classNames={classes}
                          variant="filled"
                          radius="sm"
                          size="xs"
                        >
                          <span>{constants.availableReactions[reaction as ReviewReactions]}</span>
                        </Chip>
                      ))}
                    </Group>
                    {/* TODO add "hide owned" */}
                  </Chip.Group>
                )}
              </Group>
              <Group className={classes.filtersWrapper} gap={8} wrap="nowrap">
                <SortFilter
                  className="justify-center"
                  type={isVideo ? 'videos' : 'images'}
                  value={sort}
                  onChange={(x) => replace({ sort: x as ImageSort })}
                />
                <MediaFiltersDropdown
                  query={{
                    ...query,
                    period,
                    types,
                    withMeta,
                    followed,
                    fromPlatform,
                    baseModels,
                    tools,
                    techniques,
                    requiringMeta,
                    notPublished,
                    scheduled,
                  }}
                  filterType={isVideo ? 'videos' : 'images'}
                  onChange={(filters) => replace(filters)}
                  size="compact-sm"
                  className="w-full justify-center"
                  hideMediaTypes
                  // The Published/Draft toggle above owns this on these two tabs,
                  // so the moderator chip would be a second control for the same
                  // state. Dropped HERE only — the chip is the sole way to reach
                  // unpublished content on /images, /videos, collections, tool
                  // feeds and model galleries, none of which have a toggle.
                  exclude={PROFILE_EXCLUDED_FILTERS}
                  isSameUser={isSameUser}
                  // Reactions span other creators, and the jump is resolved within one.
                  jumpToSort={viewingReactions ? undefined : sort}
                />
              </Group>
            </Group>
            {userLoading ? (
              <Center p="xl">
                <Loader />
              </Center>
            ) : !user ? (
              <NoContent />
            ) : (
              <ImagesInfinite
                filterType={isVideo ? 'videos' : 'images'}
                landscapeSpan
                firstRowPriority
                // The store merge keeps any key these overrides don't mention, and
                // every one of them ANDs against this tab's single user.
                disableStoreFilters
                filters={{
                  ...query,
                  period,
                  sort,
                  types,
                  withMeta,
                  fromPlatform,
                  hidden: undefined,
                  reactions: viewingReactions ? reactions ?? availableReactions : undefined,
                  userId: viewingReactions ? undefined : user.id,
                  username: viewingReactions ? undefined : username,
                  notPublished: viewingReactions ? undefined : notPublished,
                  jumpTo: viewingReactions ? undefined : query.jumpTo,
                  scheduled,
                  followed,
                  baseModels,
                  tools,
                  techniques,
                  requiringMeta,
                  // pending: true,
                }}
                pinned={{
                  images: scanFailures.images,
                  header: scanFailures.count > 0 && (
                    <OwnScanFailuresSummary
                      count={scanFailures.count}
                      expanded={scanFailures.expanded}
                      onToggle={scanFailures.onToggle}
                    />
                  ),
                }}
                // Under a jump the feed is empty on one side of a month, not empty.
                showEmptyCta={isSameUser && !jumpToEmpty}
                emptyMessage={jumpToEmpty}
                creatorAttribution={viewingReactions && type === MediaType.image}
                // Reactions span other creators; the header bar filters only the images tab.
                searchable={!viewingReactions && !isVideo && !isAudio}
                songListName={
                  isAudio
                    ? viewingReactions
                      ? MY_REACTIONS
                      : user.username ?? undefined
                    : undefined
                }
              />
            )}
          </Stack>
        </MasonryContainer>
      </MasonryProvider>
    </Box>
  );
}

function ownMediaSection(type: MediaType): ImageSections {
  if (type === MediaType.video) return 'videos';
  if (type === MediaType.audio) return 'songs';
  return 'images';
}

function ContentToggle({
  value,
  onChange,
  type,
  ...props
}: Omit<SegmentedControlProps, 'value' | 'onChange' | 'data'> & {
  value: ImageSections;
  onChange: (value: ImageSections) => void;
  type: MediaType;
}) {
  return (
    <SegmentedControl
      {...props}
      value={value}
      onChange={(v) => onChange(v as ImageSections)}
      data={[
        {
          label: type === MediaType.audio ? 'My Songs' : `My ${titleCase(type)}s`,
          value: ownMediaSection(type),
        },
        { label: MY_REACTIONS, value: 'reactions' },
      ]}
      className="w-full sm:w-auto"
    />
  );
}
