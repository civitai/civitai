import { Loader } from '@mantine/core';
import { IconTruckDelivery } from '@tabler/icons-react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { InViewLoader } from '~/components/InView/InViewLoader';
import { NextLink } from '~/components/NextLink/NextLink';
import { useTreeFarmShipped } from './tree-farm.data';

/** Every tree that has shipped, newest first, loading more as you scroll. */
export function TreeFarmShippedSection() {
  const { data, isLoading, fetchNextPage, hasNextPage, isFetchingNextPage } = useTreeFarmShipped();
  return (
    <section className="flex flex-col gap-4" aria-label="Shipped trees">
      <EventSectionHeading
        icon={IconTruckDelivery}
        color="green"
        title="Shipped trees"
        subtitle="Finished trees, fresh in the feed. Reactions and comments stay open."
      />
      {data.length === 0 ? (
        <p className="text-dimmed text-sm">
          {isLoading ? 'Loading trees...' : 'No trees have shipped yet.'}
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 @sm:grid-cols-3 @md:grid-cols-4">
            {data.map((t) => (
              <NextLink key={t.id} href={t.href} className="overflow-hidden rounded-xl">
                <EdgeMedia
                  src={t.url}
                  width={450}
                  alt="Shipped tree"
                  className="aspect-[2/3] w-full object-cover"
                />
              </NextLink>
            ))}
          </div>
          {hasNextPage && (
            <InViewLoader loadFn={fetchNextPage} loadCondition={!isFetchingNextPage}>
              <div className="flex justify-center py-4">
                <Loader size="sm" />
              </div>
            </InViewLoader>
          )}
        </>
      )}
    </section>
  );
}
