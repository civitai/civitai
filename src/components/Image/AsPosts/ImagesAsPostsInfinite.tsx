import { keepPreviousData } from '@tanstack/react-query';
import {
  Anchor,
  Button,
  Center,
  Group,
  Loader,
  LoadingOverlay,
  Paper,
  Stack,
  Text,
  ThemeIcon,
  Title,
} from '@mantine/core';
import {
  IconCloudOff,
  IconEye,
  IconEyeOff,
  IconPlus,
  IconSettings,
  IconStar,
} from '@tabler/icons-react';
import { isEqual } from 'lodash-es';
import { useRouter } from 'next/router';
import { useEffect, useMemo, useState } from 'react';
import { useFeedBrowsingLevel } from '~/components/BrowsingLevel/useFeedBrowsingLevel';
import { ButtonTooltip } from '~/components/CivitaiWrapped/ButtonTooltip';
import { useContainerSmallerThan } from '~/components/ContainerProvider/useContainerSmallerThan';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { SortFilter } from '~/components/Filters';
import { useApplyHiddenPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { getEffectiveGalleryHiddenUserIds } from '~/components/Image/AsPosts/gallery-hidden-users';
import {
  galleryPostDimensions,
  galleryPostHeight,
} from '~/components/Image/AsPosts/gallery-post-size';
import { mergePostPages } from '~/components/Image/AsPosts/gallery-posts';
import {
  useGallerySettings,
  useModel3DGallerySettings,
} from '~/components/Image/AsPosts/gallery.utils';
import { ImagesAsPostsCard } from '~/components/Image/AsPosts/ImagesAsPostsCard';
import {
  ImagesAsPostsInfiniteProvider,
  type ImagesAsPostsSource,
} from '~/components/Image/AsPosts/ImagesAsPostsInfiniteProvider';
import { MediaFiltersDropdown } from '~/components/Image/Filters/MediaFiltersDropdown';
import { useImageFilters } from '~/components/Image/image.utils';
import { InViewLoader } from '~/components/InView/InViewLoader';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { MasonryColumnsVirtual } from '~/components/MasonryColumns/MasonryColumnsVirtual';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { FeedSongListProvider } from '~/components/Music/FeedSongList';
import { FeedWidth } from '~/components/Music/song-masonry';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { useCurrentUserSettings } from '~/components/UserSettings/hooks';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useSetFilters } from '~/providers/FiltersProvider';
import { Flags } from '~/shared/utils/flags';
import { MediaType } from '~/shared/utils/prisma/enums';
import { removeEmpty } from '~/utils/object-helpers';
import { QS } from '~/utils/qs';
import { sponsoredSlotIndex } from '~/shared/utils/promotion';
import { trpc } from '~/utils/trpc';
import { GalleryModerationModal } from './GalleryModerationModal';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';

type ModelVersionsProps = { id: number; name: string; modelId: number };

export type ImagesAsPostsInfiniteProps = {
  /**
   * Discriminated entity binding. Today the two modes are:
   *   - `model`   — regular Model gallery: versions, resource reviews,
   *                 gallery moderation settings, pinned posts.
   *   - `model3d` — Model3D gallery: no versions, no resource reviews,
   *                 server-side post pre-resolution via Post.model3dId.
   *
   * Driving the entity through a single union (rather than parallel
   * nullable fields) lets the gallery body — and every consumer that reads
   * from the provider — narrow once instead of juggling guards.
   */
  source: ImagesAsPostsSource;
  selectedVersionId?: number;
  username?: string;
  modelVersions?: ModelVersionsProps[];
  showModerationOptions?: boolean;
  showPOIWarning?: boolean;
  canReview?: boolean;
  /** Set for a version that makes audio: the gallery has its own saved filters, Audio by default. */
  audio?: boolean;
};

const LIMIT = 50;
export function ImagesAsPostsInfinite({
  source,
  username,
  modelVersions,
  selectedVersionId,
  showModerationOptions,
  showPOIWarning,
  canReview,
  audio,
}: ImagesAsPostsInfiniteProps) {
  const currentUser = useCurrentUser();
  const router = useRouter();
  const isMobile = useContainerSmallerThan('sm');
  const limit = isMobile ? LIMIT / 2 : LIMIT;

  const [showHidden, setShowHidden] = useState(false);
  const { swipeGalleryCards } = useCurrentUserSettings();

  const filterType = audio ? 'audioModelImages' : 'modelImages';
  const imageFilters = useImageFilters(filterType);
  const setFilters = useSetFilters(filterType);
  const filters = useMemo(() => {
    const entityFilter =
      source.kind === 'model'
        ? { modelId: source.model.id, modelVersionId: selectedVersionId }
        : { model3dId: source.id };
    return removeEmpty({
      ...imageFilters,
      ...entityFilter,
      username,
      hidden: showHidden, // override global hidden filter
      // types: [MediaType.image, MediaType.video], // override global types image filter
    });
  }, [imageFilters, source, selectedVersionId, username, showHidden]);

  const browsingLevel = useFeedBrowsingLevel(filters.includePG13);
  // model.getGallerySettings is Model-only; pass undefined on other sources
  // so the underlying query is disabled cleanly. The parallel Model3D hook
  // covers `source.kind === 'model3d'` with a flat hidden-image list.
  const settingsModelId = source.kind === 'model' ? source.model.id : undefined;
  const settingsModel3DId = source.kind === 'model3d' ? source.id : undefined;
  const { gallerySettings } = useGallerySettings({ modelId: settingsModelId });
  const { gallerySettings: model3dGallerySettings } = useModel3DGallerySettings({
    model3dId: settingsModel3DId,
  });
  let intersection = browsingLevel;
  if (gallerySettings?.level) {
    intersection = Flags.intersection(browsingLevel, gallerySettings.level);
  }
  // Both Model + Model3D galleries gate on the settings response (so
  // hidden ids/level are applied before the first page request); other
  // sources can start fetching immediately.
  const enabled =
    intersection > 0 &&
    (source.kind === 'model'
      ? !!gallerySettings
      : source.kind === 'model3d'
      ? !!model3dGallerySettings
      : true);
  const { data, isLoading, fetchNextPage, hasNextPage, isRefetching, isFetching } =
    trpc.image.getImagesAsPostsInfinite.useInfiniteQuery(
      { ...filters, limit, browsingLevel: intersection, preCapBrowsingLevel: browsingLevel },
      {
        getNextPageParam: (lastPage) => lastPage.nextCursor,
        trpc: { context: { skipBatch: true } },
        placeholderData: keepPreviousData,
        enabled,
        // enabled: inView,
      }
    );

  const activeGallerySettings =
    source.kind === 'model3d' ? model3dGallerySettings : gallerySettings;
  const hiddenUsers = useMemo(
    () =>
      getEffectiveGalleryHiddenUserIds({
        modelHiddenUserIds: activeGallerySettings?.hiddenUsers.map((x) => x.id),
        creatorHiddenUserIds: activeGallerySettings?.creatorHiddenUserIds,
        viewerId: currentUser?.id,
      }),
    [activeGallerySettings, currentUser?.id]
  );
  const hiddenTags = useMemo(
    () =>
      source.kind === 'model3d'
        ? model3dGallerySettings?.hiddenTags.map((x) => x.id)
        : gallerySettings?.hiddenTags.map((x) => x.id),
    [source.kind, gallerySettings?.hiddenTags, model3dGallerySettings?.hiddenTags]
  );

  // Model: hidden images are keyed by modelVersionId. Model3D: flat list
  // (no version dimension). Both collapse to a `number[]` for the
  // `useApplyHiddenPreferences` consumer below.
  const hiddenImageIds = useMemo(() => {
    if (source.kind === 'model3d') return model3dGallerySettings?.hiddenImages ?? [];
    return selectedVersionId && gallerySettings
      ? gallerySettings.hiddenImages?.[selectedVersionId] ?? []
      : [];
  }, [source.kind, selectedVersionId, gallerySettings, model3dGallerySettings]);

  const hiddenPostIds = useMemo(() => {
    if (source.kind === 'model3d') return model3dGallerySettings?.hiddenPosts ?? [];
    return selectedVersionId && gallerySettings
      ? gallerySettings.hiddenPosts?.[selectedVersionId] ?? []
      : [];
  }, [source.kind, selectedVersionId, gallerySettings, model3dGallerySettings]);

  const flatData = useMemo(
    () => (data ? mergePostPages(data.pages.map((x) => x?.items)) : undefined),
    [data]
  );
  // A sponsored post was checked against this gallery's settings when the host
  // accepted it, and a host cannot end an accepted run, so only the viewer's own
  // preferences apply to it here.
  const organicData = useMemo(
    () =>
      flatData?.filter(
        (post) => !post.sponsored && (showHidden || !hiddenPostIds.includes(post.postId))
      ),
    [flatData, showHidden, hiddenPostIds]
  );
  const sponsoredData = useMemo(() => flatData?.filter((post) => post.sponsored), [flatData]);
  const { items: sponsoredItems } = useApplyHiddenPreferences({
    type: 'posts',
    data: sponsoredData,
    // The server already held it to the cap frozen at accept, not today's cap.
    browsingLevel,
  });
  const { items: organicItems } = useApplyHiddenPreferences({
    type: 'posts',
    data: organicData,
    hiddenImages: !showHidden ? hiddenImageIds : undefined,
    hiddenUsers: !showHidden ? hiddenUsers : undefined,
    hiddenTags: !showHidden ? hiddenTags : undefined,
    browsingLevel: intersection,
  });

  const items = useMemo(() => {
    if (!sponsoredItems.length) return organicItems;
    const pinnedCount = organicItems.filter((post) => post.pinned).length;
    const at = sponsoredSlotIndex(pinnedCount, organicItems.length);
    return [...organicItems.slice(0, at), ...sponsoredItems, ...organicItems.slice(at)];
  }, [organicItems, sponsoredItems]);

  const galleryImages = useMemo(() => items.flatMap((post) => post.images), [items]);
  const hasSongs = galleryImages.some((image) => image.type === MediaType.audio);
  const audioOnly = !!audio && isEqual(imageFilters.types, [MediaType.audio]);
  const songListName = source.kind === 'model' ? source.model.name : 'this gallery';

  const handleAddPostClick = (opts?: { reviewing?: boolean }) => {
    const queryString = QS.stringify(
      source.kind === 'model'
        ? {
            modelId: source.model.id,
            modelVersionId: selectedVersionId,
            returnUrl: router.asPath,
            reviewing: opts?.reviewing,
          }
        : { model3dId: source.id, returnUrl: router.asPath }
    );

    router.push(`/posts/create?${queryString}`);
  };

  const hasHidden = hiddenImageIds.length > 0 || hiddenPostIds.length > 0;
  useEffect(() => {
    if (!hasHidden) setShowHidden(false);
  }, [hasHidden]);

  const isMuted = currentUser?.muted ?? false;
  const hasModerationPreferences =
    source.kind === 'model3d'
      ? hasHidden || !!hiddenUsers.length || !!model3dGallerySettings?.hiddenTags.length
      : hasHidden || !!hiddenUsers.length || !!gallerySettings?.hiddenTags.length;

  const providerValue = useMemo(
    () => ({
      filters,
      modelVersions,
      showModerationOptions,
      source,
      // Forwarded so the lazy per-post carousel (`galleryLazyPostImages`) can
      // reproduce the gallery's visibility for its `getInfinite({ postId })` tail
      // fetch and re-apply the same hidden preferences to the fetched tail.
      browsingLevel: intersection,
      hiddenImageIds: !showHidden ? hiddenImageIds : undefined,
      hiddenTags: !showHidden ? hiddenTags : undefined,
      hiddenUsers: !showHidden ? hiddenUsers : undefined,
      swipeGalleryCards,
    }),
    [
      filters,
      modelVersions,
      showModerationOptions,
      source,
      intersection,
      showHidden,
      hiddenImageIds,
      hiddenTags,
      hiddenUsers,
      swipeGalleryCards,
    ]
  );

  return (
    <ImagesAsPostsInfiniteProvider value={providerValue}>
      <MasonryProvider
        columnWidth={320}
        maxColumnCount={6}
        maxSingleColumnWidth={450}
        style={{ flex: 1 }}
      >
        <MasonryContainer>
          <Stack gap="md">
            <Group gap="xs">
              <Title order={2}>Gallery</Title>
              {!isMuted && (
                <Group>
                  <LoginRedirect reason="post-images">
                    <Button
                      variant="outline"
                      size="xs"
                      leftSection={<IconPlus size={16} />}
                      onClick={() => handleAddPostClick()}
                    >
                      Add Post
                    </Button>
                  </LoginRedirect>
                  {canReview && (
                    <LoginRedirect reason="create-review">
                      <Button
                        leftSection={<IconStar size={16} />}
                        variant="outline"
                        size="xs"
                        onClick={() => handleAddPostClick({ reviewing: true })}
                      >
                        Add Review
                      </Button>
                    </LoginRedirect>
                  )}
                </Group>
              )}
              <Group ml="auto" gap={8}>
                <SortFilter type={filterType} />
                <MediaFiltersDropdown filterType={filterType} size="compact-sm" hideBaseModels />
                {showModerationOptions &&
                  (source.kind === 'model' || source.kind === 'model3d') && (
                    <>
                      {hasHidden && (
                        <ButtonTooltip label={`${showHidden ? 'Hide' : 'Show'} hidden images`}>
                          <LegacyActionIcon
                            variant="light"
                            radius="xl"
                            color="red"
                            onClick={() => setShowHidden((h) => !h)}
                          >
                            {showHidden ? <IconEye size={16} /> : <IconEyeOff size={16} />}
                          </LegacyActionIcon>
                        </ButtonTooltip>
                      )}
                      {/* GalleryModerationModal (browsing-level + tag/user
                          pickers) is Model-only — it pivots on Model
                          versions. For Model3D we surface only the
                          per-image hide via the post card context menu. */}
                      {source.kind === 'model' && (
                        <ButtonTooltip label="Gallery Moderation Preferences">
                          <LegacyActionIcon
                            variant="filled"
                            radius="xl"
                            onClick={() =>
                              dialogStore.trigger({
                                component: GalleryModerationModal,
                                props: {
                                  modelId: source.model.id,
                                  isOwner: currentUser?.id === source.model.user.id,
                                },
                              })
                            }
                          >
                            <IconSettings size={16} />
                          </LegacyActionIcon>
                        </ButtonTooltip>
                      )}
                    </>
                  )}
              </Group>
            </Group>
            {showPOIWarning && (
              <Text size="sm" c="dimmed" lh={1.1}>
                This resource is intended to depict a real person. All images that use this resource
                are scanned for mature themes and manually reviewed by a moderator in accordance
                with our{' '}
                <Text component={Link} href="/content/rules/real-people" td="underline">
                  real person policy
                </Text>
                .{' '}
                <Text td="underline" component="span">
                  If you see an image that violates this policy, please report it immediately.
                </Text>
              </Text>
            )}
            {hasModerationPreferences && selectedVersionId ? (
              <Text size="xs" c="dimmed" mt="-md">
                Some images have been hidden based on moderation preferences set by the creator,{' '}
                <Link legacyBehavior href={`/images?modelVersionId=${selectedVersionId}`} passHref>
                  <Anchor inherit span>
                    view all images using this resource
                  </Anchor>
                </Link>
                .
              </Text>
            ) : null}
            {enabled && isLoading ? (
              <Paper style={{ minHeight: 200, position: 'relative' }}>
                <LoadingOverlay visible zIndex={10} />
              </Paper>
            ) : !!items.length ? (
              <div style={{ position: 'relative' }}>
                <LoadingOverlay visible={isRefetching ?? false} zIndex={9} />
                <FeedSongListProvider name={songListName} images={galleryImages}>
                  <FeedWidth>
                    {(feedWidth) => (
                      <MasonryColumnsVirtual
                        data={items}
                        imageDimensions={galleryPostDimensions}
                        adjustHeight={(args, data) => galleryPostHeight(args, data, feedWidth)}
                        maxItemHeight={600}
                        render={ImagesAsPostsCard}
                        itemId={(data) => data.images.map((x) => x.id).join('_')}
                        withAds
                        // Songs are sized at a lone column's drawn width, which the masonry does not track.
                        singleColumnRelayoutKey={
                          feedWidth > 0 && hasSongs ? Math.round(feedWidth) : undefined
                        }
                      />
                    )}
                  </FeedWidth>
                </FeedSongListProvider>
                {hasNextPage && (
                  <InViewLoader
                    loadFn={fetchNextPage}
                    loadCondition={!isFetching}
                    style={{ gridColumn: '1/-1' }}
                  >
                    <Center p="xl" style={{ height: 36 }} mt="md">
                      <Loader />
                    </Center>
                  </InViewLoader>
                )}
              </div>
            ) : (
              <Stack align="center" py="lg">
                <ThemeIcon size={128} radius={100}>
                  <IconCloudOff size={80} />
                </ThemeIcon>
                <Text fz={32} align="center">
                  {audioOnly ? 'No audio here yet' : 'No results found'}
                </Text>
                {audioOnly ? (
                  <Button variant="light" onClick={() => setFilters({ types: [] })}>
                    Show all media
                  </Button>
                ) : (
                  <Text align="center">
                    {"Try adjusting your search or filters to find what you're looking for"}
                  </Text>
                )}
              </Stack>
            )}
          </Stack>
        </MasonryContainer>
      </MasonryProvider>
    </ImagesAsPostsInfiniteProvider>
  );
}
