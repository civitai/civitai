import { Container } from '@mantine/core';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { Meta } from '~/components/Meta/Meta';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { trpc } from '~/utils/trpc';
import styles from './TreeFarm.module.scss';
import clsx from 'clsx';
import { Text } from '@mantine/core';
import { TREE_FARM_ART } from './tree-farm.types';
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
          <header
            className={clsx(styles.surface, 'relative flex flex-col rounded-3xl @md:min-h-[360px]')}
          >
            <div
              className="relative aspect-[4/3] w-full @md:absolute @md:inset-0 @md:aspect-auto"
              data-testid="hero-art"
            >
              <EdgeMedia
                src={TREE_FARM_ART.home}
                width={900}
                className="absolute inset-0 size-full object-cover @md:hidden"
                fetchPriority="high"
                alt=""
              />
              <EdgeMedia
                src={TREE_FARM_ART.hero}
                width={1600}
                className="absolute inset-0 hidden size-full object-cover object-right @md:block"
                fetchPriority="high"
                alt=""
              />
              <div
                aria-hidden
                className="absolute inset-0 @md:hidden"
                style={{
                  background:
                    'linear-gradient(to bottom, transparent 50%, var(--mantine-color-indigo-9))',
                }}
              />
              <div
                aria-hidden
                className="absolute inset-0 hidden @md:block"
                style={{
                  background:
                    'linear-gradient(to right, var(--mantine-color-indigo-9) 35%, color-mix(in srgb, var(--mantine-color-indigo-9) 80%, transparent) 50%, transparent 70%)',
                }}
              />
            </div>
            <div className="relative z-[1] flex flex-col gap-4 p-5 @md:max-w-[55%] @md:p-8">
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
            </div>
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
