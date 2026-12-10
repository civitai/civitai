import { Container } from '@mantine/core';
import { openDialog } from '~/components/Dialog/openDialog';
import { HeroVideoButton } from '~/components/Events/ScoredEvent/HeroVideoButton';
import { Meta } from '~/components/Meta/Meta';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import styles from './TreeFarm.module.scss';
import clsx from 'clsx';
import { Button, Text } from '@mantine/core';
import { IconPlant, IconShoppingBag } from '@tabler/icons-react';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { TreeFarmGoalCard } from './TreeFarmGoalCard';
import { TreeFarmGoalSection } from './TreeFarmGoalSection';
import { TreeFarmHangHint } from './TreeFarmHangHint';
import { TreeFarmLeaderboardPreview } from './TreeFarmLeaderboardPreview';
import { TreeFarmLineSection } from './TreeFarmLineSection';
import { TreeFarmOrnamentsSection } from './TreeFarmOrnamentsSection';
import { TreeFarmSkyArt } from './TreeFarmSkyArt';
import { TreeFarmShippedSection } from './TreeFarmShippedSection';
import { TreeFarmShopSection } from './TreeFarmShopSection';
import {
  useSkyBlend,
  useTreeFarmGoal,
  useTreeFarmLineValue,
  selectLineTopic,
  useTreeFarmMine,
  useTreeFarmMyMilestones,
} from './tree-farm.data';
import { useTreeFarmLive, useTreeFarmLiveSurface } from './tree-farm-live';
import { TREE_FARM_HERO_VIDEO } from './tree-farm.types';

export function TreeFarmEventPage() {
  const currentUser = useCurrentUser();
  const signedIn = !!currentUser;
  // Not the whole line: a page subscribed to it re-renders every section on every hang.
  useTreeFarmLive({ topic: useTreeFarmLineValue(selectLineTopic, null) });
  const { data: goal } = useTreeFarmGoal();
  const { data: mine } = useTreeFarmMyMilestones();
  const { data: ornaments } = useTreeFarmMine();
  const ownsOrnament = signedIn && ornaments.ornaments.length > 0;
  const sky = useSkyBlend();
  const features = useFeatureFlags();
  const canPlant = signedIn && !!features.treeFarm2026Private;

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
              <TreeFarmSkyArt art="home" sky={sky} width={900} className="@md:hidden" />
              <TreeFarmSkyArt
                art="hero"
                sky={sky}
                width={1600}
                className="hidden object-right @md:block"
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
              <HeroVideoButton
                video={TREE_FARM_HERO_VIDEO}
                onClick={() =>
                  openDialog(() => import('~/components/Events/ScoredEvent/EventVideoModal'), {
                    video: TREE_FARM_HERO_VIDEO,
                  })
                }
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
              <TreeFarmGoalCard goal={goal} />
              <Button
                onClick={() =>
                  document.getElementById('shop')?.scrollIntoView({ behavior: 'smooth' })
                }
                variant="light"
                color="red"
                radius="xl"
                leftSection={<IconShoppingBag size={16} />}
                className="self-start"
              >
                Visit the shop
              </Button>
              {canPlant && (
                <Button
                  onClick={() =>
                    openDialog(() => import('~/components/Events/TreeFarm/TreeFarmPlantDialog'), {})
                  }
                  variant="light"
                  color="green"
                  radius="xl"
                  leftSection={<IconPlant size={16} />}
                  className="self-start"
                  data-testid="tree-farm-open-plant"
                >
                  Plant a private tree
                </Button>
              )}
            </div>
          </header>
          {ownsOrnament && (
            <div className="flex flex-col gap-4">
              <TreeFarmHangHint />
              <TreeFarmLineSection />
            </div>
          )}
          <TreeFarmOrnamentsSection signedIn={signedIn} />
          <GoalSurface>
            <TreeFarmGoalSection goal={goal} mine={signedIn ? mine : []} signedIn={signedIn} />
          </GoalSurface>
          <TreeFarmLeaderboardPreview signedIn={signedIn} />
          <TreeFarmShopSection />
          <TreeFarmShippedSection />
        </div>
      </Container>
    </>
  );
}

function GoalSurface({ children }: { children: React.ReactNode }) {
  return <div ref={useTreeFarmLiveSurface()}>{children}</div>;
}
