import { IconTruckDelivery } from '@tabler/icons-react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { NextLink } from '~/components/NextLink/NextLink';
import { useTreeFarmShipped } from './tree-farm.data';

export function TreeFarmShippedSection() {
  const { data } = useTreeFarmShipped();
  return (
    <section className="flex flex-col gap-4" aria-label="Shipped trees">
      <EventSectionHeading
        icon={IconTruckDelivery}
        color="green"
        title="Shipped trees"
        subtitle="Finished trees, fresh in the feed. Reactions and comments stay open."
      />
      {data.length === 0 ? (
        <p className="text-dimmed text-sm">No trees have shipped yet.</p>
      ) : (
        <div className="grid grid-cols-2 gap-3 @sm:grid-cols-3 @md:grid-cols-6">
          {data.map((t) => (
            <NextLink key={t.id} href={t.href} className="overflow-hidden rounded-xl">
              <EdgeMedia
                src={t.url}
                width={300}
                alt="Shipped tree"
                className="aspect-[2/3] w-full object-cover"
              />
            </NextLink>
          ))}
        </div>
      )}
    </section>
  );
}
