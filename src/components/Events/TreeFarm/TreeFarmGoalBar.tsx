import { Text } from '@mantine/core';
import { TreeFarmMeter } from './TreeFarmMeter';
import type { TreeFarmGoal } from './tree-farm.types';
import { goalProgress } from './tree-farm.utils';

export function TreeFarmGoalBar({ goal }: { goal: TreeFarmGoal }) {
  const { next, fraction, remaining } = goalProgress(goal.treesShipped, goal.milestones);
  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <Text fw={800} className="text-lg">
          {goal.treesShipped} trees shipped
        </Text>
        <Text size="xs" c="gray.4">
          {!next
            ? 'Every unlock reached'
            : remaining === null
            ? 'Next unlock coming soon'
            : `${remaining} to ${next.cosmetic?.name ?? 'the next unlock'}`}
        </Text>
      </div>
      <div className="px-3">
        <TreeFarmMeter fraction={fraction} label="Trees shipped toward the community goal" />
      </div>
    </div>
  );
}
