import { Button, Text } from '@mantine/core';
import { IconGift } from '@tabler/icons-react';
import clsx from 'clsx';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { CosmeticSample } from '~/components/Shop/CosmeticSample';
import { NextLink } from '~/components/NextLink/NextLink';
import { formatDate } from '~/utils/date-helpers';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import styles from './TreeFarm.module.scss';
import { TreeFarmGoalBar } from './TreeFarmGoalBar';
import type { TreeFarmGoal, TreeFarmMyMilestone } from './tree-farm.types';

export function TreeFarmGoalSection({
  goal,
  mine,
  signedIn,
  onClaimed,
}: {
  goal: TreeFarmGoal;
  mine: TreeFarmMyMilestone[];
  signedIn: boolean;
  onClaimed: () => void;
}) {
  const claim = trpc.user.claimCosmetic.useMutation({
    onSuccess: onClaimed,
    onError: (error) =>
      showErrorNotification({ title: 'Unable to claim', error: new Error(error.message) }),
  });
  return (
    <section className="flex flex-col gap-4" aria-label="Community goal">
      <EventSectionHeading
        icon={IconGift}
        color="red"
        title="Community goal"
        subtitle="Every tree shipped unlocks rewards for everyone who helped."
      />
      <div className={clsx(styles.surface, 'rounded-2xl p-4')}>
        <TreeFarmGoalBar goal={goal} />
        <div className="mt-4 grid grid-cols-1 gap-3 @sm:grid-cols-3">
          {goal.milestones.map((m) => {
            const state = mine.find((x) => x.id === m.id);
            return (
              <div
                key={m.id}
                className={clsx(styles.tile, 'flex flex-col items-center gap-2 rounded-xl p-3')}
                style={m.reached ? undefined : { opacity: 0.7 }}
              >
                {m.cosmetic ? (
                  <CosmeticSample cosmetic={m.cosmetic as never} size="md" />
                ) : (
                  <IconGift size={48} aria-hidden />
                )}
                <Text size="sm" fw={700} ta="center">
                  {m.cosmetic?.name ?? 'Reward coming soon'}
                </Text>
                <Text size="xs" c="gray.4">
                  {m.reached ? 'Unlocked' : m.at === null ? 'Coming soon' : `At ${m.at} trees`}
                </Text>
                <Text size="xs" c="gray.4">
                  Claim by {formatDate(m.claimsCloseAt, 'MMM D, YYYY')}
                </Text>
                {signedIn && state?.claimed ? (
                  <Text size="xs" fw={700} c="green.3">
                    Claimed
                  </Text>
                ) : (
                  <Button
                    size="compact-md"
                    radius="xl"
                    color="red"
                    disabled={!signedIn || !state?.claimable}
                    loading={claim.isPending && claim.variables?.id === state?.cosmeticId}
                    onClick={() =>
                      state?.cosmeticId != null && claim.mutate({ id: state.cosmeticId })
                    }
                  >
                    Claim
                  </Button>
                )}
                {state?.claimable && m.claimUrl && (
                  <Text component={NextLink} href={m.claimUrl} size="xs" c="gray.4" td="underline">
                    Open claim page
                  </Text>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
