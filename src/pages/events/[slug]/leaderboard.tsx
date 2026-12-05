import { Button, Container, Text } from '@mantine/core';
import clsx from 'clsx';
import { useState } from 'react';
import { TreeFarmGate } from '~/components/Events/TreeFarm/TreeFarmGate';
import {
  TreeFarmBoardTabs,
  TreeFarmCelebrationBoard,
} from '~/components/Events/TreeFarm/TreeFarmCelebrationBoard';
import styles from '~/components/Events/TreeFarm/TreeFarm.module.scss';
import { CelebrationOptInGate } from '~/components/Events/TreeFarm/TreeFarmLeaderboardPreview';
import type { TreeFarmBoard } from '~/components/Events/TreeFarm/tree-farm.types';
import { TREE_FARM_EVENT } from '~/components/Events/TreeFarm/tree-farm.types';
import { Meta } from '~/components/Meta/Meta';
import { NextLink } from '~/components/NextLink/NextLink';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { createServerSideProps } from '~/server/utils/server-side-helpers';

const LIMIT = 100;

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

  return (
    <>
      <Meta
        title="Tree Farm celebration board | Civitai"
        canonical={`/events/${TREE_FARM_EVENT}/leaderboard`}
      />
      <Container size="md" className="flex flex-col gap-4 pb-10">
        <Button
          component={NextLink}
          href={`/events/${TREE_FARM_EVENT}`}
          variant="subtle"
          size="compact-sm"
          className="self-start"
        >
          Back to the Tree Farm
        </Button>
        <h1 className="m-0 text-3xl font-extrabold">Tree Farm celebration board</h1>
        <Text c="dimmed">Thank you to everyone hanging ornaments and helping trees ship.</Text>
        <div
          className={clsx(styles.surface, 'flex flex-col gap-3 overflow-hidden rounded-2xl p-4')}
        >
          <CelebrationOptInGate signedIn={!!currentUser}>
            <TreeFarmBoardTabs board={board} onChange={setBoard} />
            <TreeFarmCelebrationBoard board={board} limit={LIMIT} signedIn={!!currentUser} />
          </CelebrationOptInGate>
        </div>
      </Container>
    </>
  );
}
