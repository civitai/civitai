import { Loader, Text } from '@mantine/core';
import { IconTruckDelivery } from '@tabler/icons-react';
import clsx from 'clsx';
import { memo, useMemo } from 'react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { InViewLoader } from '~/components/InView/InViewLoader';
import { NextLink } from '~/components/NextLink/NextLink';
import { CardStickerOverlay } from '~/components/Sticker/CardStickerOverlay';
import { StickerPlacementBatchProvider } from '~/components/Sticker/StickerPlacementBatchProvider';
import { VirtualGrid } from '~/components/VirtualGrid/VirtualGrid';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import styles from './TreeFarm.module.scss';
import { useTreeFarmShipped } from './tree-farm.data';
import { useInView } from '~/hooks/useInView';
import { TREE_FARM_ART } from './tree-farm.types';
import { useTreeFarmLiveSurface } from './tree-farm-live';

// Memo on a prop-less component is deliberate: it stops page re-renders (line push, poll) here.
export const TreeFarmShippedSection = memo(function TreeFarmShippedSection() {
  const surfaceRef = useTreeFarmLiveSurface<HTMLElement>();
  const { data, isLoading, fetchNextPage, hasNextPage, isFetchingNextPage } = useTreeFarmShipped();
  const imageIds = useMemo(() => data.map((t) => t.id), [data]);
  return (
    <section
      ref={surfaceRef}
      id="shipped-trees"
      className="flex scroll-mt-20 flex-col gap-4"
      aria-label="Shipped trees"
    >
      <EventSectionHeading
        icon={IconTruckDelivery}
        color="green"
        title="Shipped trees"
        subtitle="Finished trees, fresh in the feed. Reactions and comments stay open."
      />
      {data.length === 0 ? (
        isLoading ? (
          <p className="text-dimmed text-sm">Loading trees...</p>
        ) : (
          <div
            className={clsx(
              styles.surface,
              'relative flex aspect-[4/3] flex-col justify-end rounded-2xl @md:aspect-[5/2]'
            )}
            data-testid="shipped-empty"
          >
            <EdgeMedia
              src={TREE_FARM_ART.shippedEmpty}
              width={1200}
              alt=""
              className="absolute inset-0 size-full object-cover object-center"
            />
            <div
              aria-hidden
              className="absolute inset-0"
              style={{
                background:
                  'linear-gradient(to bottom, transparent 40%, color-mix(in srgb, var(--mantine-color-dark-9) 85%, transparent))',
              }}
            />
            <div className="relative flex flex-col items-center gap-1 px-5 pb-6 text-center">
              <Text size="xs" fw={700} tt="uppercase" lts={0.5} c="yellow.3">
                The truck is waiting
              </Text>
              <h3 className="m-0 text-2xl font-semibold leading-tight">No trees shipped yet</h3>
              <Text size="sm" c="gray.3">
                As trees fill up, they&apos;ll ship here.
              </Text>
            </div>
          </div>
        )
      ) : (
        <StickerPlacementBatchProvider imageIds={imageIds} alwaysFetch>
          {/* Six rows of overscan so rows mount well before they reach the screen; with less, each
              row mounts as it scrolls in and the scroll drops frames. */}
          <VirtualGrid
            items={data}
            render={ShippedTreeCell}
            getKey={(t) => t.id}
            columnWidth={150}
            maxColumnCount={4}
            gap={12}
            estimateRowHeight={(width) => Math.round(width * 1.5) + 44}
            overscan={6}
          />
          {hasNextPage && (
            <InViewLoader loadFn={fetchNextPage} loadCondition={!isFetchingNextPage}>
              <div className="flex justify-center py-4">
                <Loader size="sm" />
              </div>
            </InViewLoader>
          )}
        </StickerPlacementBatchProvider>
      )}
    </section>
  );
});

/**
 * Ornaments are drawn small on a feed card, so the CDN's smallest rung (96) is enough. Asked as 80 so a
 * crop of up to 1.2x still snaps to 96, not 320. Size against the tree-farm:ornament-scale KV row if it is retuned.
 */
const ORNAMENT_ARTWORK_WIDTH = 80;

type ShippedTree = ReturnType<typeof useTreeFarmShipped>['data'][number];

function ShippedTreeCell({ data: t }: { data: ShippedTree }) {
  return (
    <ShippedTreeCard id={t.id} url={t.url} href={t.href} number={t.number} sponsor={t.sponsor} />
  );
}

// Primitive props, so section updates skip existing cards' wrapper and tree image (passing the tree
// object would defeat memo). The sponsor is the cached image's user object, which keeps its
// identity until a re-fetch.
const ShippedTreeCard = memo(function ShippedTreeCard({
  id,
  url,
  href,
  number,
  sponsor,
}: {
  id: number;
  url: string;
  href: string;
  number: number | null;
  sponsor: ShippedTree['sponsor'];
}) {
  // The virtualizer mounts a row inside the scroll frame (a flushSync render); the ornaments
  // arrive later, from the observer's callback, so that frame only pays for the tree image.
  const { ref, inView } = useInView();
  return (
    <div
      ref={ref}
      className={clsx(styles.surface, 'flex min-w-0 flex-1 flex-col gap-2 rounded-xl p-2')}
    >
      <div className="relative overflow-hidden rounded-lg">
        <NextLink href={href} className="block">
          <EdgeMedia
            src={url}
            width={450}
            alt={number ? `Tree ${number}` : 'Shipped tree'}
            className="block aspect-[2/3] w-full object-cover"
          />
        </NextLink>
        {inView && (
          <CardStickerOverlay
            imageId={id}
            revealStickers
            liftOnLayer
            artworkWidth={ORNAMENT_ARTWORK_WIDTH}
          />
        )}
      </div>
      {!!number && (
        <Text size="sm" fw={700} className="px-1">
          Tree #{number}
        </Text>
      )}
      {sponsor && (
        // min-w-0 all the way down, or a long name runs past the card instead of truncating.
        <div
          className="flex min-w-0 items-center gap-1.5 px-1 [&_.mantine-Group-root]:min-w-0 [&_.mantine-Group-root]:max-w-full [&_.mantine-Stack-root]:min-w-0"
          data-testid="shipped-tree-sponsor"
        >
          <Text size="xs" c="gray.4" className="shrink-0">
            by
          </Text>
          <UserAvatar user={sponsor} withUsername size="xs" linkToProfile />
        </div>
      )}
    </div>
  );
});
