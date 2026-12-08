import { Loader, Text } from '@mantine/core';
import { IconTruckDelivery } from '@tabler/icons-react';
import clsx from 'clsx';
import { useMemo } from 'react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { InViewLoader } from '~/components/InView/InViewLoader';
import { NextLink } from '~/components/NextLink/NextLink';
import { CardStickerOverlay } from '~/components/Sticker/CardStickerOverlay';
import { StickerPlacementBatchProvider } from '~/components/Sticker/StickerPlacementBatchProvider';
import styles from './TreeFarm.module.scss';
import { useTreeFarmShipped } from './tree-farm.data';
import { TREE_FARM_ART } from './tree-farm.types';
import { useTreeFarmLiveSurface } from './tree-farm-live';

export function TreeFarmShippedSection() {
  const surfaceRef = useTreeFarmLiveSurface<HTMLElement>();
  const { data, isLoading, fetchNextPage, hasNextPage, isFetchingNextPage } = useTreeFarmShipped();
  const imageIds = useMemo(() => data.map((t) => t.id), [data]);
  return (
    <section ref={surfaceRef} className="flex flex-col gap-4" aria-label="Shipped trees">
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
          <div className="grid grid-cols-2 gap-3 @sm:grid-cols-3 @md:grid-cols-4">
            {data.map((t) => (
              <div
                key={t.id}
                className={clsx(styles.surface, 'flex flex-col gap-2 rounded-xl p-2')}
              >
                <div className="relative overflow-hidden rounded-lg">
                  <NextLink href={t.href} className="block">
                    <EdgeMedia
                      src={t.url}
                      width={450}
                      alt={t.number ? `Tree ${t.number}` : 'Shipped tree'}
                      className="block aspect-[2/3] w-full object-cover"
                    />
                  </NextLink>
                  <CardStickerOverlay imageId={t.id} revealStickers />
                </div>
                {!!t.number && (
                  <Text size="sm" fw={700} className="px-1">
                    Tree #{t.number}
                  </Text>
                )}
              </div>
            ))}
          </div>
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
}
