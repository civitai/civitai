import { ActionIcon, Button, Text } from '@mantine/core';
import { IconGift, IconX } from '@tabler/icons-react';
import clsx from 'clsx';
import { useNavBannersDismissed } from '~/components/AppLayout/NavAnnouncementSlot/nav-banners-dismissed';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { HeroBulbs } from '~/components/Events/ScoredEvent/HeroBulbs';
import { HomeBlockWrapper } from '~/components/HomeBlocks/HomeBlockWrapper';
import { NextLink } from '~/components/NextLink/NextLink';
import {
  eventHomeBlockCollapseId,
  eventHomeBlockDisplay,
} from '~/components/HomeBlocks/scored-event-home-block.utils';
import { CosmeticSample } from '~/components/Shop/CosmeticSample';
import styles from './TreeFarm.module.scss';
import { IconTreeFarmPine } from './TreeFarmPineIcon';
import {
  useNameplateSampleName,
  useTreeFarmAccess,
  useTreeFarmGoal,
  useTreeFarmLine,
} from './tree-farm.data';
import { useTreeFarmLive } from './tree-farm-live';
import type { TreeFarmGoal } from './tree-farm.types';
import { TREE_FARM_ART, TREE_FARM_EVENT } from './tree-farm.types';
import { firstOpenTree, goalProgress } from './tree-farm.utils';

const BULB_COLORS = ['#fa5252', '#fab005', '#40c057', '#4dabf7'];

/**
 * The Tree Farm's home block: the event banner alone, at the Birthday block's footprint. Its X
 * shrinks it to a bar and the bar's Show opens it again; it has no hidden state.
 */
export function TreeFarmHomeHeader() {
  const { dismissed, dismiss, restore } = useNavBannersDismissed();
  const collapseId = eventHomeBlockCollapseId(TREE_FARM_EVENT);
  const collapsed = eventHomeBlockDisplay(TREE_FARM_EVENT, dismissed) === 'collapsed';

  return (
    <HomeBlockWrapper py={collapsed ? 16 : 32}>
      {collapsed ? (
        <TreeFarmHomeBar onExpand={() => restore(collapseId)} />
      ) : (
        <TreeFarmHomeBanner onCollapse={() => dismiss(collapseId)} />
      )}
    </HomeBlockWrapper>
  );
}

function TreeFarmHomeBar({ onExpand }: { onExpand: () => void }) {
  const { data: goal } = useTreeFarmGoal();
  const { next } = goalProgress(goal.treesShipped, goal.milestones);
  return (
    <div
      className={clsx(
        styles.surface,
        'mx-auto flex max-w-[1400px] items-center gap-3 rounded-2xl p-2 pr-3'
      )}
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
        {next?.at != null
          ? `${goal.treesShipped} / ${next.at} trees shipped`
          : `${goal.treesShipped} trees shipped`}
      </Text>
      <Button
        size="compact-sm"
        radius="xl"
        variant="white"
        color="dark"
        className="relative z-[3]"
        onClick={onExpand}
      >
        Show
      </Button>
    </div>
  );
}

function TreeFarmHomeBanner({ onCollapse }: { onCollapse: () => void }) {
  const { data: line } = useTreeFarmLine();
  useTreeFarmLive({ topic: line.liveTopic });
  const { data: goal } = useTreeFarmGoal();
  const { canPlay } = useTreeFarmAccess();
  const tree = firstOpenTree(line.trees);

  return (
    <div
      className={clsx(
        styles.surface,
        'mx-auto grid max-w-[1400px] rounded-[18px] @md:h-[212px] @md:grid-cols-[minmax(0,1fr)_340px]'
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
        onClick={onCollapse}
      >
        <IconX size={14} />
      </ActionIcon>
      <div className="relative z-[3] flex min-w-0 flex-col justify-center gap-2.5 px-[22px] py-4 pt-7">
        <Text size="xs" fw={700} tt="uppercase" lts={0.5} c="gray.4">
          Holiday event
        </Text>
        <Text component="div" className="text-2xl font-extrabold leading-tight">
          Fill the trees together.{' '}
          <span
            className="bg-clip-text text-transparent"
            style={{ backgroundImage: `linear-gradient(90deg, ${BULB_COLORS.join(', ')})` }}
          >
            Hang an ornament.
          </span>
        </Text>
        <SlimGoal goal={goal} />
        <div className="flex flex-wrap gap-2">
          <Button
            component={NextLink}
            href={`/events/${TREE_FARM_EVENT}#the-line`}
            radius="xl"
            color="yellow"
            autoContrast
            disabled={!tree || !canPlay}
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
      <div className="relative h-[130px] overflow-hidden @md:h-auto @max-md:order-first">
        {/* Faded out by its own alpha, so it melts into the surface's gradient behind it. */}
        <EdgeMedia
          src={TREE_FARM_ART.homeSlice}
          width={900}
          alt=""
          // EdgeImage caps its own width at the requested width; the column decides it here.
          style={{ maxWidth: 'none' }}
          className="absolute inset-0 size-full object-cover object-right [mask-image:linear-gradient(to_top,transparent,#000_55%)] @md:[mask-image:linear-gradient(to_right,transparent,#000_45%)]"
        />
      </div>
    </div>
  );
}

/** The next reward as a thumbnail beside the bar of trees shipped toward it. */
function SlimGoal({ goal }: { goal: TreeFarmGoal }) {
  const { next, fraction } = goalProgress(goal.treesShipped, goal.milestones);
  const sampleName = useNameplateSampleName();
  const pct = Math.round(fraction * 100);
  const reward = next?.cosmetic ?? null;

  return (
    <div className="flex max-w-[480px] items-center gap-2.5">
      <div
        className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-black/55 ring-1 ring-inset ring-white/10 [&>div]:!w-auto [&_img]:max-h-8 [&_img]:w-auto [&_img]:object-contain"
        title={reward?.name}
      >
        {reward ? (
          <CosmeticSample cosmetic={reward as never} size="sm" sampleText={sampleName} />
        ) : (
          <IconGift size={20} aria-hidden />
        )}
      </div>
      <div
        role="progressbar"
        aria-label="Trees shipped toward the next unlock"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={next ? pct : 100}
        className="relative h-7 min-w-0 flex-1 overflow-hidden rounded-full border border-white/20 bg-black/40"
      >
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-green-700 to-green-300 transition-[width] duration-700 motion-reduce:transition-none"
          style={{ width: `${next ? Math.max(pct, 3) : 100}%` }}
        />
        <div className="relative flex h-full items-center gap-2 truncate px-3 text-sm font-semibold [text-shadow:0_1px_2px_rgb(0_0_0/0.6)]">
          <IconTreeFarmPine size={16} aria-hidden className="shrink-0 text-yellow-4" />
          {next?.at != null
            ? `${goal.treesShipped} / ${next.at} trees shipped`
            : `${goal.treesShipped} trees shipped`}
        </div>
      </div>
    </div>
  );
}
