import { Button, Text } from '@mantine/core';
import { IconTruckDelivery } from '@tabler/icons-react';
import clsx from 'clsx';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { IconTree } from '@tabler/icons-react';
import styles from './TreeFarm.module.scss';
import { TreeFarmMeter } from './TreeFarmMeter';
import { TreeFarmTreeImage } from './TreeFarmTreeImage';
import TreeFarmTreeModal from './TreeFarmTreeModal';
import { useNow, useTreeFarmAccess } from './tree-farm.data';
import type { TreeFarmTree } from './tree-farm.types';
import { TREE_CAPACITY } from './tree-farm.types';
import { formatCountdown, secondsUntil, treeFill } from './tree-farm.utils';

export function TreeFarmLineSection({ trees }: { trees: TreeFarmTree[] }) {
  const now = useNow(trees.some((t) => t.status === 'full'));
  return (
    <section className="flex flex-col gap-4" aria-label="The line">
      <EventSectionHeading
        icon={IconTree}
        color="green"
        title="The line"
        subtitle="Three trees, 20 ornaments each. A full tree ships to the feed."
      />
      <div className="grid grid-cols-1 gap-4 @sm:grid-cols-3">
        {trees.map((tree) => (
          <TreeCard key={tree.treeId} tree={tree} now={now} />
        ))}
      </div>
    </section>
  );
}

function TreeCard({ tree, now }: { tree: TreeFarmTree; now: Date | null }) {
  const { canPlay } = useTreeFarmAccess();
  const seconds = secondsUntil(tree.shipsAt, now);
  const full = tree.status === 'full';
  return (
    <div className={clsx(styles.surface, 'flex flex-col gap-3 rounded-2xl p-3')}>
      <div className="relative overflow-hidden rounded-xl">
        <TreeFarmTreeImage
          tree={tree}
          width={450}
          alt={`Tree ${tree.slot + 1}`}
          className="aspect-[2/3] w-full object-cover"
        />
        {full && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/60">
            <IconTruckDelivery size={32} />
            <Text fw={800}>Shipping {seconds != null ? formatCountdown(seconds) : ''}</Text>
          </div>
        )}
      </div>
      <div>
        <div className="mb-1 flex items-baseline justify-between">
          <Text size="sm" fw={700}>
            Tree {tree.slot + 1}
          </Text>
          <Text size="sm" fw={800} aria-label={`${tree.ornaments} of ${TREE_CAPACITY} ornaments`}>
            {tree.ornaments}/{TREE_CAPACITY}
          </Text>
        </div>
        <TreeFarmMeter fraction={treeFill(tree)} label={`Tree ${tree.slot + 1} fill`} />
      </div>
      <Button
        radius="xl"
        variant="white"
        color="dark"
        size="sm"
        disabled={full || !canPlay}
        onClick={() => dialogStore.trigger({ component: TreeFarmTreeModal, props: { tree } })}
      >
        {full ? 'Loading' : 'Hang an ornament'}
      </Button>
    </div>
  );
}
