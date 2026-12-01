import { Button, Text } from '@mantine/core';
import clsx from 'clsx';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { NextLink } from '~/components/NextLink/NextLink';
import styles from './TreeFarm.module.scss';
import { TreeFarmGoalBar } from './TreeFarmGoalBar';
import { TreeFarmMeter } from './TreeFarmMeter';
import { firstOpenTree } from './TreeFarmOrnamentsSection';
import { TreeFarmTreeImage } from './TreeFarmTreeImage';
import TreeFarmTreeModal from './TreeFarmTreeModal';
import { useTreeFarmAccess, useTreeFarmGoal, useTreeFarmLine } from './tree-farm.data';
import { TREE_CAPACITY, TREE_FARM_EVENT } from './tree-farm.types';
import { treeFill } from './tree-farm.utils';

/** Sits above the Fresh Trees row: the goal, a way to hang an ornament, and the tree filling now. */
export function TreeFarmHomeHeader() {
  const { data: line } = useTreeFarmLine();
  const { data: goal } = useTreeFarmGoal();
  const { canPlay } = useTreeFarmAccess();
  const tree = firstOpenTree(line.trees);
  return (
    <div
      className={clsx(styles.surface, 'mb-4 grid gap-4 rounded-2xl p-4 @sm:grid-cols-[1fr_180px]')}
      data-testid="tree-farm-home-header"
    >
      <div className="flex min-w-0 flex-col gap-3">
        <Text size="xs" fw={700} tt="uppercase" lts={0.5} c="gray.3">
          Holiday Tree Farm
        </Text>
        <TreeFarmGoalBar goal={goal} />
        <div className="flex flex-wrap gap-2">
          <Button
            radius="xl"
            color="red"
            disabled={!tree || !canPlay}
            onClick={() =>
              tree && dialogStore.trigger({ component: TreeFarmTreeModal, props: { tree } })
            }
          >
            Hang your ornament
          </Button>
          <Button
            component={NextLink}
            href={`/events/${TREE_FARM_EVENT}`}
            radius="xl"
            variant="white"
            color="dark"
          >
            See the Tree Farm
          </Button>
        </div>
      </div>
      {tree && (
        <div className={clsx(styles.tile, 'max-@sm:hidden flex flex-col gap-2 rounded-xl p-2')}>
          <TreeFarmTreeImage
            tree={tree}
            width={300}
            alt="The tree filling now"
            className="aspect-[2/3] w-full rounded-lg object-cover"
          />
          <Text size="xs" fw={700}>
            {tree.ornaments}/{TREE_CAPACITY} ornaments
          </Text>
          <TreeFarmMeter fraction={treeFill(tree)} label="Tree filling now" />
        </div>
      )}
    </div>
  );
}
