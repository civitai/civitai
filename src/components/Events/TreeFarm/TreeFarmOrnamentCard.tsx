import { Text } from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { IconCheck, IconClock, IconGift, IconSparkles } from '@tabler/icons-react';
import clsx from 'clsx';
import { HatArt } from '~/components/Events/ScoredEvent/HatArt';
import { TIERED } from '~/components/Events/ScoredEvent/EventHatTile';
import { EVENT_CARD_SURFACE } from '~/components/Events/ScoredEvent/scored-event.utils';
import { formatDate } from '~/utils/date-helpers';
import { TREE_FARM_TIER_COLOR, type TreeFarmMyOrnament } from './tree-farm.types';
import { ornamentFrameStyle, ornamentTierRank } from './tree-farm.utils';

/** An owned ornament, dressed as its shop tile without the price. */
export function TreeFarmOrnamentCard({
  ornament,
  civchan,
}: {
  ornament: TreeFarmMyOrnament;
  /** Present only while Civchan's master switch is on. */
  civchan?: { hangs: boolean; onToggle: () => void; disabled?: boolean };
}) {
  const { hungToday } = ornament;
  const tier = ornamentTierRank(ornament.tier);
  return (
    <div
      data-testid="my-ornament"
      className={clsx(
        'relative flex flex-col gap-2 rounded-lg border-2 border-solid border-gray-3 p-2 [--tile-bg:white]',
        'dark:border-dark-4 dark:[--tile-bg:var(--mantine-color-dark-6)]',
        EVENT_CARD_SURFACE,
        tier > 0 && TIERED
      )}
      style={ornamentFrameStyle(tier)}
    >
      {ornament.url ? (
        <HatArt
          url={ornament.url}
          color={TREE_FARM_TIER_COLOR}
          width={192}
          className={clsx(hungToday && 'opacity-40 grayscale')}
        />
      ) : (
        <div className="grid aspect-square w-full place-items-center rounded-md bg-gray-1 dark:bg-dark-7">
          <IconGift size={32} className="text-dimmed" />
        </div>
      )}
      <Tooltip
        label={
          !hungToday
            ? 'Ready to hang'
            : ornament.readyAt
            ? `Recharging, ready again ${formatDate(ornament.readyAt, 'MMM D, h:mm A')}`
            : 'Recharging'
        }
      >
        <span
          data-testid="my-ornament-status"
          aria-label={hungToday ? 'Recharging' : 'Ready'}
          className={clsx(
            'absolute right-2 top-2 z-[1] grid size-5 place-items-center rounded-full text-white',
            hungToday ? 'bg-gray-6' : 'bg-green-7'
          )}
        >
          {hungToday ? <IconClock size={14} stroke={2.5} /> : <IconCheck size={14} stroke={3} />}
        </span>
      </Tooltip>
      {civchan && (
        <Tooltip label={civchan.hangs ? 'Civchan hangs this one' : "You'll hang this one yourself"}>
          <button
            type="button"
            data-testid="my-ornament-civchan"
            aria-pressed={civchan.hangs}
            aria-label="Civchan hangs this one"
            onClick={civchan.onToggle}
            disabled={civchan.disabled}
            className={clsx(
              'absolute right-8 top-2 z-[1] grid size-5 place-items-center rounded-full text-white',
              civchan.hangs ? 'bg-[var(--mantine-color-pink-6)]' : 'bg-gray-6 opacity-50'
            )}
          >
            <IconSparkles size={14} stroke={2.5} />
          </button>
        </Tooltip>
      )}
      <Text fw={700} size="sm" truncate px={2} title={ornament.name}>
        {ornament.name}
      </Text>
    </div>
  );
}
