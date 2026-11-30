import { Text } from '@mantine/core';
import { TreeFarmMeter } from './TreeFarmMeter';
import type { TreeFarmGoal } from './tree-farm.types';
import { goalProgress } from './tree-farm.utils';

/** The site-wide trees-shipped bar with a marker per milestone. */
export function TreeFarmGoalBar({ goal }: { goal: TreeFarmGoal }) {
  const { next, fraction, remaining } = goalProgress(goal.treesShipped, goal.milestones);
  const sorted = [...goal.milestones].sort((a, b) => a.at - b.at);
  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <Text fw={800} className="text-lg">
          {goal.treesShipped} trees shipped
        </Text>
        <Text size="xs" c="gray.4">
          {next
            ? `${remaining} to ${next.cosmetic?.name ?? 'the next unlock'}`
            : 'Every unlock reached'}
        </Text>
      </div>
      <div className="relative px-3 pb-6">
        <TreeFarmMeter fraction={fraction} label="Trees shipped toward the community goal" />
        {sorted.map((m, i) => (
          <div
            key={m.id}
            className="absolute top-0 -translate-x-1/2 text-center"
            style={{ left: `${((i + 1) / sorted.length) * 100}%` }}
          >
            <div
              className={
                m.reached ? 'mx-auto h-2.5 w-0.5 bg-yellow-4' : 'mx-auto h-2.5 w-0.5 bg-gray-5'
              }
            />
            <Text size="10px" c="gray.4" mt={2}>
              {m.at}
            </Text>
          </div>
        ))}
      </div>
    </div>
  );
}
