import { Button, Text } from '@mantine/core';
import { IconConfetti } from '@tabler/icons-react';
import clsx from 'clsx';
import { useState } from 'react';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { NextLink } from '~/components/NextLink/NextLink';
import styles from './TreeFarm.module.scss';
import { TreeFarmBoardTabs, TreeFarmCelebrationBoard } from './TreeFarmCelebrationBoard';
import type { TreeFarmBoard } from './tree-farm.types';
import { TREE_FARM_EVENT } from './tree-farm.types';

export function TreeFarmLeaderboardPreview({ signedIn }: { signedIn: boolean }) {
  const [board, setBoard] = useState<TreeFarmBoard>('ornaments');
  return (
    <section className="flex flex-col gap-4" aria-label="Celebration board">
      <EventSectionHeading icon={IconConfetti} color="yellow" title="Celebration board">
        <Button
          component={NextLink}
          href={`/events/${TREE_FARM_EVENT}/leaderboard`}
          variant="subtle"
          size="compact-sm"
        >
          View all
        </Button>
      </EventSectionHeading>
      <div className={clsx(styles.surface, 'flex flex-col gap-3 rounded-2xl p-4')}>
        <Text size="sm" c="gray.3">
          Thank you to everyone hanging ornaments and helping trees ship.
        </Text>
        <TreeFarmBoardTabs board={board} onChange={setBoard} />
        <TreeFarmCelebrationBoard board={board} limit={5} signedIn={signedIn} />
        <Button
          component={NextLink}
          href={`/events/${TREE_FARM_EVENT}/cheer-board`}
          variant="light"
          size="compact-sm"
          className="self-center"
        >
          See everyone
        </Button>
      </div>
    </section>
  );
}
