import { Button, SegmentedControl, Text } from '@mantine/core';
import { IconTrophy } from '@tabler/icons-react';
import clsx from 'clsx';
import { useState } from 'react';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { NextLink } from '~/components/NextLink/NextLink';
import styles from './TreeFarm.module.scss';
import { BOARD_LABELS as LABELS, TreeFarmBoardRows } from './TreeFarmBoardRows';
import { useTreeFarmLeaderboard, useTreeFarmMyRanks } from './tree-farm.data';
import type { TreeFarmBoard } from './tree-farm.types';
import { TREE_FARM_EVENT } from './tree-farm.types';

export function TreeFarmLeaderboardPreview({ signedIn }: { signedIn: boolean }) {
  const [board, setBoard] = useState<TreeFarmBoard>('ornaments');
  const { data } = useTreeFarmLeaderboard(board);
  const { data: ranks } = useTreeFarmMyRanks();
  const mine = signedIn ? ranks[board] : null;
  return (
    <section className="flex flex-col gap-4" aria-label="Leaderboard">
      <EventSectionHeading icon={IconTrophy} color="yellow" title="Leaderboard">
        <Button
          component={NextLink}
          href={`/events/${TREE_FARM_EVENT}/leaderboard`}
          variant="subtle"
          size="compact-sm"
        >
          Full leaderboard
        </Button>
      </EventSectionHeading>
      <div className={clsx(styles.surface, 'flex flex-col gap-3 rounded-2xl p-4')}>
        <SegmentedControl
          fullWidth
          value={board}
          onChange={(v) => setBoard(v as TreeFarmBoard)}
          data={(Object.keys(LABELS) as TreeFarmBoard[]).map((b) => ({
            value: b,
            label: LABELS[b],
          }))}
        />
        <TreeFarmBoardRows rows={data.rows.slice(0, 5)} />
        {mine && (
          <Text size="xs" c="gray.3" ta="center">
            You: {mine.rank ? `#${mine.rank}` : 'unranked'} · {mine.count}
          </Text>
        )}
      </div>
    </section>
  );
}
