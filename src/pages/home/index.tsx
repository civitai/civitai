import { Box, Button, Group, Text, Title } from '@mantine/core';
import { Announcements } from '~/components/Announcements/Announcements';
import { Popover } from '~/components/MantineOverlays';
import { IconArrowRight, IconInfoCircle } from '@tabler/icons-react';
import React, { useCallback, useEffect, useState } from 'react';
import { AdBanner } from '~/components/Ads/AdPlacements';
import { FeedLayout } from '~/components/AppLayout/FeedLayout';
import { Page } from '~/components/AppLayout/Page';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { CollectionHomeBlock } from '~/components/HomeBlocks/CollectionHomeBlock';
import { FeaturedCollectionsHomeBlock } from '~/components/HomeBlocks/FeaturedCollectionsHomeBlock';
import { CosmeticShopSectionHomeBlock } from '~/components/HomeBlocks/CosmeticShopSectionHomeBlock';
import { EventHomeBlock } from '~/components/HomeBlocks/EventHomeBlock';
import { FeaturedModelVersionHomeBlock } from '~/components/HomeBlocks/FeaturedModelVersionHomeBlock';
import { HomeBlockSentinel } from '~/components/HomeBlocks/HomeBlockSentinel';
import { HomeBlocksSkeleton } from '~/components/HomeBlocks/HomeBlockSkeleton';
import { homeBlockContentId } from '~/components/HomeBlocks/homeBlockContentId';
import { firstCardBlockIndex } from '~/components/HomeBlocks/homeBlockPriority';
import { HomeBlockShuffleSeedProvider } from '~/components/HomeBlocks/homeBlockShuffle';
import { FeedHomeBlock } from '~/components/HomeBlocks/FeedHomeBlock';
import { LeaderboardsHomeBlock } from '~/components/HomeBlocks/LeaderboardsHomeBlock';
import { SocialHomeBlock } from '~/components/HomeBlocks/SocialHomeBlock';
import ImagesInfinite from '~/components/Image/Infinite/ImagesInfinite';
import { IsClient } from '~/components/IsClient/IsClient';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { Meta } from '~/components/Meta/Meta';
import { ModelsInfinite } from '~/components/Model/Infinite/ModelsInfinite';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { env } from '~/env/client';
import { isProd } from '~/env/other';
import { useInView } from '~/hooks/useInView';
import { ImageSort, ModelSort } from '~/server/common/enums';
import {
  publicBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { HomeBlockType, MetricTimeframe } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';
import classes from './index.module.css';

/**
 * `shuffleSeed`: from a server render that prefetched the first block of cards, so the blocks shuffle
 * the same way on the server and in the browser (`homeBlockShuffle`).
 */
export function Home({ shuffleSeed }: { shuffleSeed?: number } = {}) {
  const { data: homeBlocks = [], isLoading: isLoadingHomeBlocks } =
    trpc.homeBlock.getHomeBlocks.useQuery({});
  const { data: homeExcludedTags = [], isLoading: isLoadingExcludedTags } =
    trpc.tag.getHomeExcluded.useQuery(undefined, { trpc: { context: { skipBatch: true } } });

  const [displayModelsInfiniteFeed, setDisplayModelsInfiniteFeed] = useState(false);
  const { ref, inView } = useInView();

  const isLoading = isLoadingHomeBlocks;
  const priorityBlockIndex = firstCardBlockIndex(homeBlocks);

  // Blocks below the fold mount one at a time as the reader nears them: mounted at once, every
  // block's cards and images load before the first scroll, which stalls a phone.
  const eagerBlocks = Math.max(priorityBlockIndex + 1, 2);
  const [nearBlocks, setNearBlocks] = useState(0);
  const mountedBlocks = Math.max(nearBlocks, eagerBlocks);
  const allBlocksMounted = mountedBlocks >= homeBlocks.length;
  const mountNextBlock = useCallback(
    () => setNearBlocks((n) => Math.max(n, eagerBlocks) + 1),
    [eagerBlocks]
  );

  useEffect(() => {
    if (inView && !displayModelsInfiniteFeed) {
      setDisplayModelsInfiniteFeed(true);
    }
  }, [inView, displayModelsInfiniteFeed, setDisplayModelsInfiniteFeed]);

  return (
    <HomeBlockShuffleSeedProvider seed={shuffleSeed}>
      <Meta
        title="Civitai | Discover and Create AI Art"
        description="Explore thousands of free Stable Diffusion & Flux models, create and share AI-generated art, and join the world's largest community of generative AI creators."
        canonical="/"
        alternate="/home"
      />

      <div className={classes.container}>
        {isLoading ? (
          <HomeBlocksSkeleton />
        ) : (
          <BrowsingLevelProvider browsingLevel={sfwBrowsingLevelsFlag}>
            {homeBlocks.slice(0, mountedBlocks).map((homeBlock, i) => {
              const showAds = i % 2 === 1 && i > 0;
              // The first block of cards is on screen at first paint: its first cards load first.
              const priority = i === priorityBlockIndex;
              // Placed and keyed by its own row; its content read by the id it shares with every
              // other viewer of the block (a system block's clone reads its source's).
              const contentId = homeBlockContentId(homeBlock);
              return (
                <React.Fragment key={homeBlock.id}>
                  {homeBlock.type === HomeBlockType.Collection && (
                    <CollectionHomeBlock
                      homeBlockId={contentId}
                      metadata={homeBlock.metadata}
                      blockIndex={i}
                      priority={priority}
                    />
                  )}
                  {homeBlock.type === HomeBlockType.FeaturedCollections && (
                    <FeaturedCollectionsHomeBlock
                      homeBlockId={contentId}
                      metadata={homeBlock.metadata}
                      blockIndex={i}
                      priority={priority}
                    />
                  )}
                  {/* {homeBlock.type === HomeBlockType.Announcement && (
                    <AnnouncementHomeBlock homeBlockId={homeBlock.id} />
                  )} */}
                  {homeBlock.type === HomeBlockType.Feed && (
                    <FeedHomeBlock
                      homeBlockId={contentId}
                      metadata={homeBlock.metadata}
                      blockIndex={i}
                      priority={priority}
                    />
                  )}
                  {homeBlock.type === HomeBlockType.Leaderboard && (
                    <LeaderboardsHomeBlock homeBlockId={contentId} metadata={homeBlock.metadata} />
                  )}
                  {homeBlock.type === HomeBlockType.Social && (
                    <SocialHomeBlock metadata={homeBlock.metadata} />
                  )}
                  {homeBlock.type === HomeBlockType.Event && (
                    <EventHomeBlock metadata={homeBlock.metadata} />
                  )}
                  {homeBlock.type === HomeBlockType.CosmeticShop && (
                    <CosmeticShopSectionHomeBlock
                      metadata={homeBlock.metadata}
                      homeBlockId={contentId}
                    />
                  )}
                  {homeBlock.type === HomeBlockType.FeaturedModelVersion && (
                    <FeaturedModelVersionHomeBlock
                      homeBlockId={contentId}
                      metadata={homeBlock.metadata}
                      blockIndex={i}
                      priority={priority}
                    />
                  )}
                  {showAds && <AdBanner />}
                </React.Fragment>
              );
            })}
            {!allBlocksMounted && <HomeBlockSentinel key={mountedBlocks} onNear={mountNextBlock} />}
          </BrowsingLevelProvider>
        )}
        {/* Gated behind !isLoading, and until every block has mounted, so the lazy feed's
            useInView ref does not mount during home-block load — otherwise it can fire inView early,
            start the infinite-feed queries concurrently, and shift when the
            skeleton swaps to real blocks. Restores main's load sequencing. */}
        {!isLoading && allBlocksMounted && (
          <BrowsingLevelProvider browsingLevel={publicBrowsingLevelsFlag}>
            {env.NEXT_PUBLIC_UI_HOMEPAGE_IMAGES ? (
              <Box ref={ref}>
                <MasonryContainer py={32}>
                  {displayModelsInfiniteFeed && !isLoadingExcludedTags && (
                    <IsClient>
                      <Group mb="md" justify="space-between">
                        <Group>
                          <Title className="text-2xl @sm:text-3xl">Images</Title>
                          <Popover withArrow width={380}>
                            <Popover.Target>
                              <Box
                                role="button"
                                tabIndex={0}
                                aria-label="About this section"
                                display="inline-block"
                                style={{ lineHeight: 0.3, cursor: 'pointer' }}
                                color="white"
                              >
                                <IconInfoCircle size={20} />
                              </Box>
                            </Popover.Target>
                            <Popover.Dropdown maw="100%">
                              <Text size="sm" mb="xs">
                                Pre-filtered list of the highest rated images post by the community
                                over the last week
                              </Text>
                            </Popover.Dropdown>
                          </Popover>
                        </Group>

                        <Link legacyBehavior href="/images" passHref>
                          <Button
                            h={34}
                            component="a"
                            variant="subtle"
                            rightSection={<IconArrowRight size={16} />}
                          >
                            View all
                          </Button>
                        </Link>
                      </Group>

                      <ImagesInfinite
                        showAds
                        disableStoreFilters
                        filters={{
                          period: MetricTimeframe.Week,
                          sort: ImageSort.MostReactions,
                          withMeta: true,
                        }}
                      />
                    </IsClient>
                  )}
                </MasonryContainer>
              </Box>
            ) : (
              <Box ref={ref}>
                <MasonryContainer py={32}>
                  {displayModelsInfiniteFeed && !isLoadingExcludedTags && (
                    <IsClient>
                      <Group mb="md" justify="space-between">
                        <Group>
                          <Title className="text-2xl @sm:text-3xl">Models</Title>
                          <Popover withArrow width={380}>
                            <Popover.Target>
                              <Box
                                role="button"
                                tabIndex={0}
                                aria-label="About this section"
                                display="inline-block"
                                style={{ lineHeight: 0.3, cursor: 'pointer' }}
                                color="white"
                              >
                                <IconInfoCircle size={20} />
                              </Box>
                            </Popover.Target>
                            <Popover.Dropdown maw="100%">
                              <Text size="sm" mb="xs">
                                Pre-filtered list of models uploaded by the community that are the
                                highest rated over the last week
                              </Text>
                            </Popover.Dropdown>
                          </Popover>
                        </Group>

                        <Link legacyBehavior href="/models" passHref>
                          <Button
                            h={34}
                            component="a"
                            variant="subtle"
                            rightSection={<IconArrowRight size={16} />}
                          >
                            View all
                          </Button>
                        </Link>
                      </Group>

                      <ModelsInfinite
                        showAds
                        disableStoreFilters
                        filters={{
                          // excludedImageTagIds: homeExcludedTags.map((tag) => tag.id),
                          excludedTagIds: homeExcludedTags.map((tag) => tag.id),
                          // Required to override localStorage filters
                          period: isProd ? MetricTimeframe.Week : MetricTimeframe.AllTime,
                          sort: ModelSort.HighestRated,
                          types: undefined,
                          collectionId: undefined,
                          earlyAccess: false,
                          status: undefined,
                          checkpointType: undefined,
                          baseModels: undefined,
                          hidden: undefined,
                        }}
                      />
                    </IsClient>
                  )}
                </MasonryContainer>
              </Box>
            )}
          </BrowsingLevelProvider>
        )}
      </div>
    </HomeBlockShuffleSeedProvider>
  );
}

export default Page(Home, {
  announcements: <Announcements className="mb-3" />,
  InnerLayout: FeedLayout,
  browsingLevel: publicBrowsingLevelsFlag,
});
