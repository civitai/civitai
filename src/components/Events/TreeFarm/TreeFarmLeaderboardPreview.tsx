import { Button, SegmentedControl, Text } from '@mantine/core';
import { IconTrophy } from '@tabler/icons-react';
import clsx from 'clsx';
import { useState } from 'react';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { NextLink } from '~/components/NextLink/NextLink';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import styles from './TreeFarm.module.scss';
import { useTreeFarmLeaderboard, useTreeFarmMyRanks } from './tree-farm.data';
import type { TreeFarmBoard } from './tree-farm.types';
import { TREE_FARM_EVENT } from './tree-farm.types';

const LABELS: Record<TreeFarmBoard, string> = {
  ornaments: 'Ornaments hung',
  trees: 'Trees helped',
};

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
        {data.rows.length === 0 ? (
          <Text size="sm" c="gray.4" ta="center" py="md">
            No one on the board yet. Hang the first ornament.
          </Text>
        ) : (
          <ol className="m-0 flex list-none flex-col gap-1 p-0">
            {data.rows.slice(0, 5).map((r) => (
              <li
                key={r.user.id}
                className={clsx(styles.tile, 'flex items-center gap-3 rounded-lg px-3 py-2')}
              >
                <Text fw={800} w={24}>
                  {r.rank}
                </Text>
                <div className="min-w-0 flex-1">
                  <UserAvatar userId={r.user.id} user={r.user} withUsername linkToProfile />
                </div>
                <Text fw={800}>{r.count}</Text>
              </li>
            ))}
          </ol>
        )}
        {mine && (
          <Text size="xs" c="gray.3" ta="center">
            You: {mine.rank ? `#${mine.rank}` : 'unranked'} · {mine.count}
          </Text>
        )}
      </div>
    </section>
  );
}
