import { Button, Container, SegmentedControl, Text } from '@mantine/core';
import clsx from 'clsx';
import { useState } from 'react';
import { TreeFarmGate } from '~/components/Events/TreeFarm/TreeFarmGate';
import { BOARD_LABELS, TreeFarmBoardRows } from '~/components/Events/TreeFarm/TreeFarmBoardRows';
import styles from '~/components/Events/TreeFarm/TreeFarm.module.scss';
import {
  useTreeFarmLeaderboard,
  useTreeFarmMyRanks,
} from '~/components/Events/TreeFarm/tree-farm.data';
import type { TreeFarmBoard } from '~/components/Events/TreeFarm/tree-farm.types';
import { TREE_FARM_EVENT } from '~/components/Events/TreeFarm/tree-farm.types';
import { Meta } from '~/components/Meta/Meta';
import { NextLink } from '~/components/NextLink/NextLink';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { createServerSideProps } from '~/server/utils/server-side-helpers';

const LIMIT = 100;

// Only the Tree Farm has this board; any other event's slug is a 404.
export const getServerSideProps = createServerSideProps({
  resolver: async ({ ctx }) =>
    ctx.query.slug === TREE_FARM_EVENT ? { props: {} } : { notFound: true },
});

export default function TreeFarmLeaderboardPage() {
  return (
    <TreeFarmGate>
      <TreeFarmLeaderboard />
    </TreeFarmGate>
  );
}

function TreeFarmLeaderboard() {
  const currentUser = useCurrentUser();
  const [board, setBoard] = useState<TreeFarmBoard>('ornaments');
  const { data } = useTreeFarmLeaderboard(board, LIMIT);
  const { data: ranks } = useTreeFarmMyRanks();
  const mine = currentUser ? ranks[board] : null;

  return (
    <>
      <Meta
        title="Tree Farm leaderboard | Civitai"
        canonical={`/events/${TREE_FARM_EVENT}/leaderboard`}
      />
      <Container size="sm" className="flex flex-col gap-4 pb-10">
        <Button
          component={NextLink}
          href={`/events/${TREE_FARM_EVENT}`}
          variant="subtle"
          size="compact-sm"
          className="self-start"
        >
          Back to the Tree Farm
        </Button>
        <h1 className="m-0 text-3xl font-extrabold">Tree Farm leaderboard</h1>
        <div className={clsx(styles.surface, 'flex flex-col gap-3 rounded-2xl p-4')}>
          <SegmentedControl
            fullWidth
            value={board}
            onChange={(v) => setBoard(v as TreeFarmBoard)}
            data={(Object.keys(BOARD_LABELS) as TreeFarmBoard[]).map((b) => ({
              value: b,
              label: BOARD_LABELS[b],
            }))}
          />
          <TreeFarmBoardRows rows={data.rows} />
          {mine && (
            <Text size="sm" c="gray.3" ta="center">
              You: {mine.rank ? `#${mine.rank}` : 'unranked'} · {mine.count}
            </Text>
          )}
        </div>
      </Container>
    </>
  );
}
