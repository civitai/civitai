import { AspectRatio, Box, Skeleton } from '@mantine/core';
import { useMemo } from 'react';
import { ArticleCard } from '~/components/Cards/ArticleCard';
import { ImageCard } from '~/components/Cards/ImageCard';
import { RemixFlyoutLayoutProvider } from '~/components/RemixGallery/remix-flyout-layout';
import { ModelCard } from '~/components/Cards/ModelCard';
import { isHomeBlockPriorityItem } from '~/components/HomeBlocks/homeBlockPriority';
import { PostCard } from '~/components/Cards/PostCard';
import { HomeBlockWrapper } from '~/components/HomeBlocks/HomeBlockWrapper';
import { useApplyHiddenPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { ImagesProvider } from '~/components/Image/Providers/ImagesProvider';
import { useHydratedImageReactions } from '~/components/Reaction/useHydratedImageReactions';
import { useViewerEventDecorations } from '~/components/Decorations/useViewerEventDecorations';
import { ReactionSettingsProvider } from '~/components/Reaction/ReactionSettingsProvider';
import { FeaturedCollectionHeader } from '~/components/HomeBlocks/FeaturedCollectionHeader';
import { ITEMS_PER_ROW } from '~/components/HomeBlocks/homeBlockItems';
import {
  dedupeOrder,
  useDedupedCappedItems,
  useModelClaimKeys,
} from '~/components/HomeBlocks/homeBlockDedupe';
import { contestCollectionReactionsHidden } from '~/components/Collections/collection.utils';
import classes from '~/components/HomeBlocks/HomeBlock.module.scss';
import type { HomeBlockMetaSchema } from '~/server/schema/home-block.schema';
import type { PickedFeaturedCollection } from '~/server/services/home-block.service';
import { CollectionMode } from '~/shared/utils/prisma/enums';
import { collectionHidesHatTurf } from '~/components/HatTurf/hat-turf.utils';
import { shuffle } from '~/utils/array-helpers';
import { trpc } from '~/utils/trpc';

type Props = {
  homeBlockId: number;
  metadata: HomeBlockMetaSchema;
  blockIndex: number;
  /** The page's first block of cards; see `homeBlockPriority`. */
  priority?: boolean;
};

export const FeaturedCollectionsHomeBlock = ({ homeBlockId, blockIndex, priority }: Props) => {
  const { data: homeBlock, isLoading } = trpc.homeBlock.getHomeBlock.useQuery(
    { id: homeBlockId },
    { trpc: { context: { skipBatch: true } } }
  );

  const picks = homeBlock?.pickedCollections ?? [];

  if (!isLoading && picks.length === 0) return null;

  if (isLoading) {
    return (
      <HomeBlockWrapper py={32}>
        <FeaturedCollectionSection
          pick={{ collection: null, items: [], rows: 2, limit: 8 }}
          order={dedupeOrder(blockIndex)}
          isLoading
        />
      </HomeBlockWrapper>
    );
  }

  return (
    <>
      {picks.map((pick, subIndex) =>
        pick.collection ? (
          <HomeBlockWrapper key={pick.collection.id} py={32}>
            <FeaturedCollectionSection
              pick={pick}
              order={dedupeOrder(blockIndex, subIndex)}
              // Only the first section sits at the top of the block.
              priority={priority && subIndex === 0}
            />
          </HomeBlockWrapper>
        ) : null
      )}
    </>
  );
};

type SectionProps = { order: number; priority?: boolean } & (
  | { pick: PickedFeaturedCollection; isLoading?: false }
  | {
      pick: { collection: null; items: []; rows: number; limit: number; maxPerUser?: number };
      isLoading: true;
    }
);

function FeaturedCollectionSection({ pick, isLoading, order, priority }: SectionProps) {
  const { collection, items: rawItems } = pick;
  const rows = pick.rows;
  const maxPerUser = pick.maxPerUser;

  const shuffled = useMemo(() => shuffle([...(rawItems ?? [])]), [rawItems]);
  const shuffledData = useMemo(() => shuffled.map((x: { data: unknown }) => x.data), [shuffled]);
  const firstType = (shuffled[0] as { type?: string } | undefined)?.type ?? 'image';
  const type = firstType as 'image' | 'model' | 'post' | 'article';

  const { loadingPreferences, items: filtered } = useApplyHiddenPreferences({
    type: `${type}s` as 'images' | 'models' | 'posts' | 'articles',
    data: shuffledData as any,
  });

  // Served from the same shared, viewer-agnostic entry the feed block is, so image items arrive
  // with `reactions: []` for every viewer. Passed straight into the cap rather than held in a
  // binding of its own, which removes the INVITED mistake of rendering the un-hydrated list —
  // not every one: `filtered` is still in scope, and so is what `ImagesProvider` is handed below.
  const modelKeysFor = useModelClaimKeys();
  const items = useDedupedCappedItems(
    useHydratedImageReactions(useViewerEventDecorations(filtered, { entity: type }), {
      entity: type,
    }) as {
      id: number;
      user?: { id: number } | null;
    }[],
    {
      order,
      entity: type,
      rows,
      maxPerUser,
      keysFor: type === 'model' ? modelKeysFor : undefined,
    }
  );

  const title = collection?.name ?? 'Collection';
  const link = collection ? `/collections/${collection.id}` : '#';
  const curator = collection?.user ?? null;

  const Header =
    collection && !isLoading ? (
      <Box mb="md">
        <FeaturedCollectionHeader title={title} link={link} curator={curator} />
      </Box>
    ) : null;

  return (
    <div style={{ '--count': items.length, '--rows': rows } as React.CSSProperties}>
      <Box mb="md">{Header}</Box>
      {isLoading || loadingPreferences ? (
        <div className={classes.grid}>
          {Array.from({ length: ITEMS_PER_ROW * rows }).map((_, index) => (
            <AspectRatio ratio={7 / 9} key={index} className="m-2">
              <Skeleton width="100%" />
            </AspectRatio>
          ))}
        </div>
      ) : (
        <div className={classes.grid}>
          <RemixFlyoutLayoutProvider layout="side">
            <ImagesProvider
              hideReactionCount={collection?.mode === CollectionMode.Contest}
              hideHatTurf={collectionHidesHatTurf(collection)}
              images={type === 'image' ? (items as any) : undefined}
            >
              <ReactionSettingsProvider
                settings={{
                  hideReactionCount: collection?.mode === CollectionMode.Contest,
                  hideReactions: collection ? contestCollectionReactionsHidden(collection) : false,
                }}
              >
                {(items as any[]).map((item: any, idx: number) => {
                  const itemPriority = isHomeBlockPriorityItem(priority, idx);
                  return (
                    <div key={item.id ?? idx} className="p-2">
                      {type === 'model' && (
                        <ModelCard data={item} forceInView priority={itemPriority} />
                      )}
                      {type === 'image' && <ImageCard data={item} priority={itemPriority} />}
                      {type === 'post' && <PostCard data={item} priority={itemPriority} />}
                      {type === 'article' && <ArticleCard data={item} priority={itemPriority} />}
                    </div>
                  );
                })}
              </ReactionSettingsProvider>
            </ImagesProvider>
          </RemixFlyoutLayoutProvider>
        </div>
      )}
    </div>
  );
}
