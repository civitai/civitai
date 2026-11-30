import { Container } from '@mantine/core';
import { Meta } from '~/components/Meta/Meta';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { trpc } from '~/utils/trpc';
import styles from './TreeFarm.module.scss';
import clsx from 'clsx';
import { Text } from '@mantine/core';
import { TreeFarmGoalBar } from './TreeFarmGoalBar';
import { TreeFarmGoalSection } from './TreeFarmGoalSection';
import { TreeFarmLeaderboardPreview } from './TreeFarmLeaderboardPreview';
import { TreeFarmLineSection } from './TreeFarmLineSection';
import { TreeFarmOrnamentsSection } from './TreeFarmOrnamentsSection';
import { TreeFarmShippedSection } from './TreeFarmShippedSection';
import { TreeFarmShopSection } from './TreeFarmShopSection';
import { useTreeFarmGoal, useTreeFarmLine, useTreeFarmMyMilestones } from './tree-farm.data';

export function TreeFarmEventPage() {
  const currentUser = useCurrentUser();
  const signedIn = !!currentUser;
  const { data: line } = useTreeFarmLine();
  const { data: goal } = useTreeFarmGoal();
  const { data: mine } = useTreeFarmMyMilestones();
  const utils = trpc.useUtils();

  return (
    <>
      <Meta title="Holiday Tree Farm | Civitai" canonical="/events/treefarm2026" />
      <Container size="lg" className="@container">
        <div className="flex flex-col gap-10 pb-10">
          <header className={clsx(styles.surface, 'flex flex-col gap-4 rounded-3xl p-5 @sm:p-8')}>
            <Text size="xs" fw={700} tt="uppercase" lts={0.5} c="gray.3">
              Holiday event
            </Text>
            <h1 className="m-0 text-3xl font-extrabold leading-tight @sm:text-5xl">
              Holiday Tree Farm
            </h1>
            <Text c="gray.3" maw={560}>
              Hang ornaments on the trees. When a tree fills it ships to the feed, and every ship
              moves the community goal.
            </Text>
            <TreeFarmGoalBar goal={goal} />
          </header>
          <TreeFarmLineSection trees={line.trees} />
          <TreeFarmOrnamentsSection trees={line.trees} signedIn={signedIn} />
          <TreeFarmGoalSection
            goal={goal}
            mine={signedIn ? mine : []}
            signedIn={signedIn}
            onClaimed={() => utils.user.getById.invalidate()}
          />
          <TreeFarmLeaderboardPreview signedIn={signedIn} />
          <TreeFarmShippedSection />
          <TreeFarmShopSection />
        </div>
      </Container>
    </>
  );
}
