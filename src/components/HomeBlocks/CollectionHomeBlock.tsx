import {
  Button,
  Group,
  Stack,
  Title,
  Text,
  ThemeIcon,
  Box,
  Anchor,
  AspectRatio,
  Skeleton,
} from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import { useMemo } from 'react';
import {
  IconArrowRight,
  IconCategory,
  IconFileText,
  IconInfoCircle,
  IconLayoutList,
  IconPhoto,
} from '@tabler/icons-react';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { ImageCard } from '~/components/Cards/ImageCard';
import { RemixFlyoutLayoutProvider } from '~/components/RemixGallery/remix-flyout-layout';
import { ModelCard } from '~/components/Cards/ModelCard';
import { isHomeBlockPriorityItem } from '~/components/HomeBlocks/homeBlockPriority';
import { HomeBlockWrapper } from '~/components/HomeBlocks/HomeBlockWrapper';
import { ITEMS_PER_ROW } from '~/components/HomeBlocks/homeBlockItems';
import { FlagRacePanel } from '~/components/HatTurf/FlagRace/FlagRacePanel';
import flagClasses from '~/components/HatTurf/FlagRace/FlagRacePanel.module.scss';
import { TreeFarmHomeHeader } from '~/components/Events/TreeFarm/TreeFarmHomeHeader';
import { useTreeFarmAccess } from '~/components/Events/TreeFarm/tree-farm.data';
import partyClasses from '~/components/HomeBlocks/ScoredEventHomeBlock.module.scss';
import { FlagEnterButton } from '~/components/HatTurf/FlagRace/FlagEnterButton';
import { HiddenFlagCard } from '~/components/HatTurf/FlagRace/HiddenFlagCard';
import { useFlagReveal } from '~/components/HatTurf/FlagRace/useFlagReveal';
import { useRevealableImages } from '~/components/HiddenPreferences/useRevealableImages';
import { FlagRaceHomeRow } from '~/components/HatTurf/FlagRace/FlagRaceCollapsedBar';
import { SelectionNote } from '~/components/HomeBlocks/SelectionNote';
import { dedupeOrder, useDedupedCappedItems } from '~/components/HomeBlocks/homeBlockDedupe';
import { useHydratedImageReactions } from '~/components/Reaction/useHydratedImageReactions';
import { useViewerEventDecorations } from '~/components/Decorations/useViewerEventDecorations';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { PostCard } from '~/components/Cards/PostCard';
import { ArticleCard } from '~/components/Cards/ArticleCard';
import { trpc } from '~/utils/trpc';
import { useHomeBlockShuffle } from '~/components/HomeBlocks/homeBlockShuffle';
import { FlagRowProviders, useFlagRow } from '~/components/HatTurf/FlagRace/FlagRowProviders';
import classes from '~/components/HomeBlocks/HomeBlock.module.scss';
import type { HomeBlockMetaSchema } from '~/server/schema/home-block.schema';
import { ReactionSettingsProvider } from '~/components/Reaction/ReactionSettingsProvider';
import { CollectionMode } from '~/shared/utils/prisma/enums';
import { collectionHidesHatTurf } from '~/components/HatTurf/hat-turf.utils';
import { ImagesProvider } from '~/components/Image/Providers/ImagesProvider';
import { useApplyHiddenPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { contestCollectionReactionsHidden } from '~/components/Collections/collection.utils';
import { CustomMarkdown } from '~/components/Markdown/CustomMarkdown';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import clsx from 'clsx';

const icons = {
  model: IconCategory,
  image: IconPhoto,
  post: IconLayoutList,
  article: IconFileText,
};

export const CollectionHomeBlock = ({ showAds, ...props }: Props) => {
  const features = useFeatureFlags();
  // No other easy way to hide the block if the feature is disabled
  if (props.metadata.link?.includes('/articles') && !features.articles) return null;
  // The Tree Farm's block is its banner alone; the Fresh Trees list is on the event page.
  if (props.metadata.collection?.treeFarm) return <TreeFarmHomeBlock />;

  return <CollectionHomeBlockContent {...props} />;
};

function TreeFarmHomeBlock() {
  const { canRead } = useTreeFarmAccess();
  return canRead ? <TreeFarmHomeHeader /> : null;
}

const NO_ITEMS: never[] = [];

const CollectionHomeBlockContent = ({ homeBlockId, metadata, blockIndex, priority }: Props) => {
  const { data: homeBlock, isLoading } = trpc.homeBlock.getHomeBlock.useQuery(
    { id: homeBlockId },
    { trpc: { context: { skipBatch: true } } }
  );

  const currentUser = useCurrentUser();

  const { collection } = homeBlock ?? {};

  const features = useFeatureFlags();
  const flagEvent = features.flagRace ? metadata.collection?.flagRace : undefined;
  // A Flag Race row is one row that scrolls, holding every one of today's flags.
  const rows = flagEvent ? 1 : metadata.collection?.rows ?? 2;
  const flagRow = useFlagRow(flagEvent);
  const shuffled = useHomeBlockShuffle(collection?.items ?? NO_ITEMS, dedupeOrder(blockIndex));

  const shuffledData = useMemo(() => shuffled.map((x) => x.data), [shuffled]);

  // TODO - find a different way to return collections so that the type isn't set on the individual item
  const type = shuffled[0]?.type ?? 'model';
  const { loadingPreferences, items: preferred } = useApplyHiddenPreferences({
    type: `${type}s`,
    data: shuffledData,
  });

  const servedFlags = useMemo(
    () =>
      (flagRow && !loadingPreferences ? shuffledData : []) as { id: number; nsfwLevel?: number }[],
    [flagRow, loadingPreferences, shuffledData]
  );
  const flagReveal = useFlagReveal(
    servedFlags,
    preferred,
    useRevealableImages(servedFlags, preferred)
  );
  const filtered = useMemo(() => {
    if (!flagReveal.revealed.length) return preferred;
    const revealedIds = new Set(flagReveal.revealed.map((item) => item.id));
    const visibleIds = new Set(preferred.map((item) => item.id));
    return shuffledData.filter(
      (item) => visibleIds.has(item.id) || revealedIds.has(item.id)
    ) as typeof preferred;
  }, [preferred, shuffledData, flagReveal.revealed]);

  const maxPerUser = metadata.collection?.maxPerUser;
  // Served from the same shared, viewer-agnostic entry the feed block is, so image items arrive
  // with `reactions: []` and no viewer event hats for every viewer. Composed inline, so the list
  // that renders IS the hydrated one — not every mistake is removed: `filtered` is still in scope,
  // and so is what `ImagesProvider` is handed below.
  // Hydrated AFTER the cap, so both lookups are keyed on the cards shown, not the block's pool. The
  // server render carries only the block's first rows and the browser then fetches the whole block
  // (`home-page-ssr`); the shown cards stay the same across that switch, so their lookups keep their
  // key and their answer. Keyed on the pool, the switch was a new key with no answer yet, and the
  // shown cards lost the viewer's reactions until it landed: a reaction shown as not given is one a
  // click deletes (`useHydratedImageReactions`).
  const items = useViewerEventDecorations(
    useHydratedImageReactions(
      useDedupedCappedItems(filtered as { id: number; user?: { id: number } | null }[], {
        order: dedupeOrder(blockIndex),
        entity: type,
        rows: flagEvent ? Math.max(1, Math.ceil(filtered.length / ITEMS_PER_ROW)) : rows,
        maxPerUser,
      }),
      { entity: type }
    ),
    { entity: type }
  ) as typeof filtered;

  // useEffect(() => console.log({ homeBlock, filtered, items }), [homeBlock, filtered, items]);

  // useEffect(() => console.log('items'), [items]);

  // A block this viewer may not see answers not-found: render nothing rather than an empty frame.
  if (!isLoading && !homeBlock) return null;
  // A Flag Race row with no flags today (between race days, or before the first) hides, header and all.
  // Judged on the day's summary, not on what this viewer may see: a viewer blocked by every flag's
  // creator still gets the race panel.
  if (
    flagEvent &&
    !isLoading &&
    !loadingPreferences &&
    !(flagRow ? flagRow.summary.flags.length : items.length)
  )
    return null;

  if (flagRow) {
    const loading = isLoading || loadingPreferences;
    return (
      <FlagRaceHomeRow event={flagRow.event} summary={flagRow.summary}>
        <div className={flagClasses.flags}>
          {loading ? (
            Array.from({ length: flagRow.summary.flags.length }).map((_, index) => (
              <AspectRatio ratio={7 / 9} key={index}>
                <Skeleton width="100%" />
              </AspectRatio>
            ))
          ) : (
            <FlagRowProviders row={flagRow}>
              <RemixFlyoutLayoutProvider layout="side">
                <ImagesProvider
                  hideHatTurf={collectionHidesHatTurf(collection)}
                  images={type === 'image' ? (items as any) : undefined}
                >
                  {items.map((item) =>
                    type === 'image' ? <ImageCard key={item.id} data={item as any} /> : null
                  )}
                </ImagesProvider>
                {flagReveal.stillHidden.map((item) => (
                  <HiddenFlagCard
                    key={item.id}
                    imageId={item.id}
                    reason={flagReveal.reasons.get(item.id)}
                    onShow={() => flagReveal.reveal(item.id)}
                  />
                ))}
              </RemixFlyoutLayoutProvider>
            </FlagRowProviders>
          )}
        </div>
      </FlagRaceHomeRow>
    );
  }

  const link = metadata.link || `/collections/${collection?.id ?? metadata.collection?.id}`;
  // The first shown item's type, as the cards use: the first fetched item can differ between the
  // server render's first rows and the whole block.
  const Icon = icons[type];

  const hasInfo = !!(metadata.description || metadata.selectionNote);

  const MetaDataTop = (
    <Stack gap="sm">
      <Group gap="xs" justify="space-between" className={classes.header}>
        <Group wrap="nowrap">
          <Title className={classes.title} order={1} lineClamp={1}>
            {metadata.title ?? collection?.name ?? 'Collection'}{' '}
          </Title>
          {!metadata.descriptionAlwaysVisible && currentUser && hasInfo && (
            <Popover withArrow width={380}>
              <Popover.Target>
                <Box
                  role="button"
                  tabIndex={0}
                  aria-label="About this collection"
                  display="inline-block"
                  style={{ lineHeight: 0.3, cursor: 'pointer' }}
                  color="white"
                >
                  <IconInfoCircle size={20} />
                </Box>
              </Popover.Target>
              <Popover.Dropdown maw="100%">
                <Text fw={500} size="lg" mb="xs">
                  {metadata.title ?? collection?.name ?? 'Collection'}
                </Text>
                {metadata.description && (
                  <div className="mb-2 text-sm">
                    <CustomMarkdown allowedElements={['a']} unwrapDisallowed>
                      {metadata.description}
                    </CustomMarkdown>
                  </div>
                )}
                {link && (
                  <Link legacyBehavior href={link} passHref>
                    <Anchor size="sm">
                      <Group gap={4}>
                        <Text inherit>{metadata.linkText ?? 'View All'} </Text>
                        <IconArrowRight size={16} />
                      </Group>
                    </Anchor>
                  </Link>
                )}
                <SelectionNote note={metadata.selectionNote} />
              </Popover.Dropdown>
            </Popover>
          )}
        </Group>
        <Group gap="xs" wrap="nowrap">
          {flagEvent && <FlagEnterButton event={flagEvent} />}
          {link && (
            <Link legacyBehavior href={link} passHref>
              <Button
                className={classes.expandButton}
                component="a"
                variant="subtle"
                rightSection={<IconArrowRight size={16} />}
              >
                {metadata.linkText ?? 'View All'}
              </Button>
            </Link>
          )}
        </Group>
      </Group>
      {metadata.description && (metadata.descriptionAlwaysVisible || !currentUser) && (
        <div className="text-base">
          <CustomMarkdown allowedElements={['a']} unwrapDisallowed>
            {metadata.description}
          </CustomMarkdown>
        </div>
      )}
    </Stack>
  );

  const MetaDataGrid = (
    <Stack justify="center">
      <Group align="center">
        {metadata.withIcon && (
          <ThemeIcon size={50} variant="light" color="gray">
            <Icon />
          </ThemeIcon>
        )}
        <Title className={classes.title} order={1} lineClamp={1}>
          {metadata.title ?? collection?.name ?? 'Collection'}
        </Title>
      </Group>
      {metadata.description && (
        <div className="max-w-[520px]">
          <CustomMarkdown allowedElements={['a']} unwrapDisallowed>
            {metadata.description}
          </CustomMarkdown>
        </div>
      )}
      {link && (
        <div>
          <Link legacyBehavior href={link} passHref>
            <Button
              size="md"
              component="a"
              variant="light"
              color="gray"
              rightSection={<IconArrowRight size={16} />}
            >
              {metadata.linkText ?? 'View All'}
            </Button>
          </Link>
        </div>
      )}
    </Stack>
  );

  const useGrid =
    metadata.description &&
    !metadata.stackedHeader &&
    (!currentUser || metadata.descriptionAlwaysVisible);

  return (
    <HomeBlockWrapper py={32}>
      <div
        style={
          {
            '--count': items.length ?? 0,
            '--rows': rows,
          } as React.CSSProperties
        }
      >
        <Box mb="md" className={clsx({ [classes.meta]: useGrid })}>
          {MetaDataTop}
        </Box>
        {isLoading || loadingPreferences ? (
          <div
            className={clsx(classes.grid, {
              [classes.gridRow]: !!flagEvent,
              [classes.gridFlag]: !!flagEvent,
            })}
          >
            {useGrid && <div className={classes.gridMeta}>{MetaDataGrid}</div>}
            {Array.from({ length: ITEMS_PER_ROW * rows }).map((_, index) => (
              <AspectRatio ratio={7 / 9} key={index} className="m-2">
                <Skeleton width="100%" />
              </AspectRatio>
            ))}
          </div>
        ) : (
          <div
            className={clsx(classes.grid, {
              [classes.gridRow]: !!flagEvent,
              [classes.gridFlag]: !!flagEvent,
            })}
          >
            <FlagRowProviders row={flagRow}>
              <RemixFlyoutLayoutProvider layout="side">
                <ImagesProvider
                  hideReactionCount={collection?.mode === CollectionMode.Contest}
                  hideHatTurf={collectionHidesHatTurf(collection)}
                  images={type === 'image' ? (items as any) : undefined}
                >
                  <ReactionSettingsProvider
                    settings={{
                      hideReactionCount: collection?.mode === CollectionMode.Contest,
                      hideReactions: collection && contestCollectionReactionsHidden(collection),
                    }}
                  >
                    {useGrid && <div className={classes.gridMeta}>{MetaDataGrid}</div>}
                    {items.map((item, index) => {
                      const itemPriority = isHomeBlockPriorityItem(priority, index);
                      return (
                        <div key={item.id} className="p-2">
                          {type === 'model' && (
                            <ModelCard data={item as any} forceInView priority={itemPriority} />
                          )}
                          {type === 'image' && (
                            <ImageCard data={item as any} priority={itemPriority} />
                          )}
                          {type === 'post' && (
                            <PostCard data={item as any} priority={itemPriority} />
                          )}
                          {type === 'article' && (
                            <ArticleCard data={item as any} priority={itemPriority} />
                          )}
                        </div>
                      );
                    })}
                  </ReactionSettingsProvider>
                </ImagesProvider>
              </RemixFlyoutLayoutProvider>
            </FlagRowProviders>
          </div>
        )}

        {metadata.footer && (
          <Stack mt="md">
            <div className="mb-2 text-sm">
              <CustomMarkdown allowedElements={['a']} unwrapDisallowed>
                {metadata.footer}
              </CustomMarkdown>
            </div>
          </Stack>
        )}
      </div>
    </HomeBlockWrapper>
  );
};

type Props = {
  homeBlockId: number;
  metadata: HomeBlockMetaSchema;
  showAds?: boolean;
  blockIndex: number;
  /** The page's first block of cards; see `homeBlockPriority`. */
  priority?: boolean;
};
