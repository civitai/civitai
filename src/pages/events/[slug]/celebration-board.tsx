import { Button, Container } from '@mantine/core';
import { TreeFarmCheerBoard } from '~/components/Events/TreeFarm/TreeFarmLeaderboardPreview';
import { TreeFarmGate } from '~/components/Events/TreeFarm/TreeFarmGate';
import { TREE_FARM_EVENT } from '~/components/Events/TreeFarm/tree-farm.types';
import { Meta } from '~/components/Meta/Meta';
import { NextLink } from '~/components/NextLink/NextLink';
import { createServerSideProps } from '~/server/utils/server-side-helpers';

export const getServerSideProps = createServerSideProps({
  resolver: async ({ ctx }) =>
    ctx.query.slug === TREE_FARM_EVENT ? { props: {} } : { notFound: true },
});

export default function TreeFarmCelebrationBoardPage() {
  return (
    <TreeFarmGate>
      <Meta
        title="Tree Farm Celebration Board | Civitai"
        canonical={`/events/${TREE_FARM_EVENT}/celebration-board`}
      />
      <Container size="lg" className="pb-10">
        <TreeFarmCheerBoard
          header={
            <Button
              component={NextLink}
              href={`/events/${TREE_FARM_EVENT}`}
              variant="subtle"
              size="compact-sm"
              className="self-start"
            >
              Back to the Tree Farm
            </Button>
          }
        />
      </Container>
    </TreeFarmGate>
  );
}
