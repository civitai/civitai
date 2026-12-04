import { Text } from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { IconCheck, IconGift, IconSparkles } from '@tabler/icons-react';
import clsx from 'clsx';
import { EdgeImage } from '~/components/EdgeMedia/EdgeImage';
import { TIERED, tierStyle } from '~/components/Events/ScoredEvent/EventHatTile';
import type { TreeFarmMyOrnament } from './tree-farm.types';
import { ornamentTierRank } from './tree-farm.utils';

/** The shelf's tile colour, so an owned ornament wears the same tier dress it had for sale. */
const TIER_COLOR = 'var(--mantine-color-red-5)';

/** One of your ornaments: its art, its tier border, and whether it hung today. Hanging is on the line. */
export function TreeFarmOrnamentCard({
  ornament,
  resetLabel,
}: {
  ornament: TreeFarmMyOrnament;
  /** When a hung ornament is ready again. */
  resetLabel: string;
}) {
  const { hungToday } = ornament;
  const tier = ornamentTierRank(ornament.tier);
  return (
    <div
      data-testid="my-ornament"
      data-tier={tier}
      className={clsx(
        'flex flex-col gap-1.5 rounded-lg border-2 border-solid border-gray-3 p-1.5 [--tile-bg:white]',
        'dark:border-dark-4 dark:[--tile-bg:var(--mantine-color-dark-6)]',
        'bg-[var(--tile-bg)]',
        tier > 0 && TIERED
      )}
      style={tierStyle(tier, TIER_COLOR)}
    >
      <div className="relative grid aspect-square w-full place-items-center rounded-md bg-gray-1 dark:bg-dark-7">
        {ornament.url ? (
          <EdgeImage
            src={ornament.url}
            alt={ornament.name}
            options={{ height: 192, optimized: true }}
            className={clsx('h-[62%] w-auto', hungToday && 'opacity-40 grayscale')}
          />
        ) : (
          <IconGift size={32} className="text-dimmed" />
        )}
        <Tooltip
          label={hungToday ? `Hung today, ready again ${resetLabel}` : 'Ready to hang today'}
        >
          <span
            data-testid="my-ornament-status"
            aria-label={hungToday ? 'Hung today' : 'Ready'}
            className={clsx(
              'absolute right-1 top-1 flex size-5 items-center justify-center rounded-full',
              hungToday
                ? 'bg-gray-6 text-white'
                : 'bg-yellow-4 text-yellow-9 shadow-[0_0_8px_var(--mantine-color-yellow-4)]'
            )}
          >
            {hungToday ? (
              <IconCheck size={12} stroke={3} />
            ) : (
              <IconSparkles size={12} stroke={2.5} />
            )}
          </span>
        </Tooltip>
      </div>
      <Text fw={700} size="xs" truncate title={ornament.name}>
        {ornament.name}
      </Text>
    </div>
  );
}
