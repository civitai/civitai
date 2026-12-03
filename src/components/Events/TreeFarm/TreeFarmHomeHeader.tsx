import { ActionIcon, Button, Text } from '@mantine/core';
import { IconX } from '@tabler/icons-react';
import clsx from 'clsx';
import { useNavBannersDismissed } from '~/components/AppLayout/NavAnnouncementSlot/nav-banners-dismissed';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { HeroBulbs } from '~/components/Events/ScoredEvent/HeroBulbs';
import { NextLink } from '~/components/NextLink/NextLink';
import {
  eventHomeBlockCollapseId,
  eventHomeBlockDismissId,
  eventHomeBlockDisplay,
} from '~/components/HomeBlocks/scored-event-home-block.utils';
import { TreeFarmGoalCard } from './TreeFarmGoalCard';
import styles from './TreeFarm.module.scss';
import { useTreeFarmAccess, useTreeFarmGoal } from './tree-farm.data';
import { TREE_FARM_ART, TREE_FARM_EVENT } from './tree-farm.types';
import { goalProgress } from './tree-farm.utils';

const BULB_COLORS = ['#fa5252', '#fab005', '#40c057', '#4dabf7'];

/**
 * The home page's Tree Farm slice: full, shrunk to a bar, or hidden, as the scored events' home
 * block is. The panel's X shrinks it, the bar's X hides it, and the event page brings it back.
 */
export function TreeFarmHomeHeader() {
  const { data: goal } = useTreeFarmGoal();
  const { canPlay } = useTreeFarmAccess();
  const { dismissed, dismiss, restore } = useNavBannersDismissed();
  const display = eventHomeBlockDisplay(TREE_FARM_EVENT, dismissed);
  if (display === 'hidden') return null;

  if (display === 'collapsed') {
    const { next } = goalProgress(goal.treesShipped, goal.milestones);
    return (
      <div
        className={clsx(styles.surface, 'mb-4 flex items-center gap-3 rounded-2xl p-2 pr-3')}
        data-testid="tree-farm-home-collapsed"
      >
        <HeroBulbs colors={BULB_COLORS} count={22} />
        <div className="relative z-[3] h-10 w-[60px] shrink-0 overflow-hidden rounded-lg">
          <EdgeMedia
            src={TREE_FARM_ART.homeSlice}
            width={160}
            className="size-full object-cover object-right"
            alt=""
          />
        </div>
        <Text size="sm" className="relative z-[3] min-w-0 flex-1 truncate">
          <b>Holiday Tree Farm</b> ·{' '}
          {next
            ? `${goal.treesShipped} / ${next.at} trees shipped`
            : `${goal.treesShipped} trees shipped`}
        </Text>
        <Button
          size="compact-sm"
          radius="xl"
          variant="white"
          color="dark"
          className="relative z-[3]"
          onClick={() => restore(eventHomeBlockCollapseId(TREE_FARM_EVENT))}
        >
          Show
        </Button>
        <ActionIcon
          variant="subtle"
          color="gray"
          className="relative z-[3]"
          aria-label="Hide the Tree Farm"
          onClick={() =>
            dismiss(
              eventHomeBlockDismissId(TREE_FARM_EVENT),
              eventHomeBlockCollapseId(TREE_FARM_EVENT)
            )
          }
        >
          <IconX size={16} />
        </ActionIcon>
      </div>
    );
  }

  return (
    <div
      className={clsx(
        styles.surface,
        'mb-4 grid rounded-[18px] @md:grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)]'
      )}
      data-testid="tree-farm-home-header"
    >
      <HeroBulbs colors={BULB_COLORS} count={22} />
      <ActionIcon
        variant="filled"
        color="dark"
        radius="xl"
        className="!absolute right-3 top-3 z-[7] opacity-80"
        aria-label="Collapse the Tree Farm"
        onClick={() => dismiss(eventHomeBlockCollapseId(TREE_FARM_EVENT))}
      >
        <IconX size={14} />
      </ActionIcon>
      <div className="relative z-[3] flex min-w-0 flex-col gap-3 p-5 pt-7 @md:p-7">
        <Text size="xs" fw={700} tt="uppercase" lts={0.5} c="gray.4">
          Holiday event
        </Text>
        <Text component="div" className="text-2xl font-extrabold leading-tight">
          Fill the trees together.{' '}
          <span
            className="block w-fit whitespace-nowrap bg-clip-text text-transparent"
            style={{ backgroundImage: `linear-gradient(90deg, ${BULB_COLORS.join(', ')})` }}
          >
            Hang an ornament.
          </span>
        </Text>
        <Text size="sm" c="gray.4" maw={520}>
          Hang an ornament on a tree. When a tree fills it ships to the feed, and every ship moves
          the community goal.
        </Text>
        <TreeFarmGoalCard goal={goal} />
        <div className="flex flex-wrap gap-2">
          <Button
            component={NextLink}
            href={`/events/${TREE_FARM_EVENT}#the-line`}
            radius="xl"
            color="yellow"
            autoContrast
            disabled={!canPlay}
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
      <div className="max-@md:order-first max-@md:h-[200px] relative min-h-[200px] overflow-hidden">
        <EdgeMedia
          src={TREE_FARM_ART.homeSlice}
          width={900}
          alt=""
          className="absolute inset-0 size-full object-cover object-center"
        />
        <div
          aria-hidden
          className="absolute inset-0 hidden @md:block"
          style={{
            background: 'linear-gradient(to right, var(--mantine-color-indigo-9), transparent 55%)',
          }}
        />
        <div
          aria-hidden
          className="absolute inset-0 @md:hidden"
          style={{
            background:
              'linear-gradient(to bottom, transparent 55%, var(--mantine-color-indigo-9))',
          }}
        />
      </div>
    </div>
  );
}
