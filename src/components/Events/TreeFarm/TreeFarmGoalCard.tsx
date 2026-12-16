import { Text } from '@mantine/core';
import { IconGift } from '@tabler/icons-react';
import clsx from 'clsx';
import { IconTreeFarmPine } from './TreeFarmPineIcon';
import { isBannerReward, TreeFarmRewardThumb } from './TreeFarmRewardThumb';
import { useNameplateSampleName } from './tree-farm.data';
import type { TreeFarmGoal } from './tree-farm.types';
import { goalProgress } from './tree-farm.utils';
import { useTreeFarmLiveSurface } from './tree-farm-live';

/**
 * The next community-goal reward and how close the farm is to it. The reward slot has a dark backing
 * because a glowing nameplate is unreadable on the bright hero sky, and a fixed height so a badge, a
 * background and a nameplate all fit uncropped.
 */
export function TreeFarmGoalCard({ goal, className }: { goal: TreeFarmGoal; className?: string }) {
  const { next } = goalProgress(goal.treesShipped, goal.milestones);
  const reward = next?.cosmetic ?? null;
  const sampleName = useNameplateSampleName();
  const surfaceRef = useTreeFarmLiveSurface();

  return (
    <div
      ref={surfaceRef}
      className={clsx(
        'flex max-w-[480px] flex-col gap-3 rounded-2xl border border-white/20 bg-white/10 p-4 backdrop-blur-md',
        className
      )}
    >
      {/* On a phone a banner beside the text squeezes it to a word a line, so it goes above. */}
      <div
        className={clsx(
          'flex items-center gap-4',
          isBannerReward(reward as never) &&
            'max-sm:flex-col max-sm:items-start max-sm:gap-3 max-sm:[&>*]:max-w-full'
        )}
      >
        <TreeFarmRewardThumb
          reward={reward as never}
          slot="row"
          sampleText={sampleName}
          className="h-16 min-w-16 max-w-[200px] rounded-lg bg-black/55 px-2 ring-1 ring-inset ring-white/10"
          imgMax="[&_img]:max-h-14"
          fallback={<IconGift size={40} aria-hidden />}
        />
        <div className="flex min-w-0 flex-col items-start gap-1">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-yellow-400 px-3 py-0.5 text-xs font-bold leading-4 text-yellow-950">
            <IconGift size={14} aria-hidden />
            {next ? 'Next unlock' : 'Every unlock reached'}
          </span>
          <Text fw={600} className="text-lg leading-tight">
            {reward?.name ?? (next ? 'Reward coming soon' : 'Thank you, farmers')}
          </Text>
          <Text size="xs" c="gray.4">
            Everyone who helped can claim it
          </Text>
        </div>
      </div>
      <TreeFarmGoalBar goal={goal} />
    </div>
  );
}

/** Trees shipped toward the next unlock; nothing once every unlock is reached. */
export function TreeFarmGoalBar({ goal, className }: { goal: TreeFarmGoal; className?: string }) {
  const { next, fraction } = goalProgress(goal.treesShipped, goal.milestones);
  if (!next) return null;
  const pct = Math.round(fraction * 100);
  return (
    <div
      role="progressbar"
      aria-label="Trees shipped toward the next unlock"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      className={clsx(
        'relative h-7 overflow-hidden rounded-full border border-white/20 bg-black/40',
        className
      )}
    >
      <div
        className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-green-700 to-green-300 transition-[width] duration-700 motion-reduce:transition-none"
        style={{ width: `${Math.max(pct, 3)}%` }}
      />
      <div className="relative flex h-full items-center gap-2 truncate px-3 text-sm font-semibold [text-shadow:0_1px_2px_rgb(0_0_0/0.6)]">
        <IconTreeFarmPine size={16} aria-hidden className="shrink-0 text-yellow-4" />
        {next.at === null
          ? `${goal.treesShipped} trees shipped`
          : `${goal.treesShipped} / ${next.at} trees shipped`}
      </div>
    </div>
  );
}
