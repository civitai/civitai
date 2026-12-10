import { Button, Modal, Stack, Text } from '@mantine/core';
import { useState } from 'react';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { CollectionInviteLink } from '~/components/Collections/CollectionInviteLink';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { NextLink } from '~/components/NextLink/NextLink';
import { useCurrentUserRequired } from '~/hooks/useCurrentUser';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { showErrorNotification } from '~/utils/notifications';
import { numberWithCommas } from '~/utils/number-helpers';
import { PRIVATE_TREE_PRICE } from '~/shared/constants/treefarm2026.constants';
import { trpc } from '~/utils/trpc';
import {
  clearPlantAttemptId,
  loadPlantAttemptId,
  plantErrorSettled,
  savePlantAttemptId,
} from './tree-farm.plant-attempt';
import { privateTreePath } from './tree-farm.utils';

const PLANT_COLOURS: BuzzSpendType[] = ['blue', 'green', 'yellow'];

/** Pays for a private tree and hands back its invite link. */
export default function TreeFarmPlantDialog() {
  const dialog = useDialogContext();
  const currentUser = useCurrentUserRequired();
  const [attempt, setAttempt] = useState(() => loadPlantAttemptId(currentUser.id, PLANT_COLOURS));
  const plant = trpc.treeFarm.plantPrivate.useMutation({
    onSuccess: () => clearPlantAttemptId(currentUser.id, PLANT_COLOURS, attempt.attemptId),
    onError: (error) => {
      if (plantErrorSettled(error.data?.code)) {
        clearPlantAttemptId(currentUser.id, PLANT_COLOURS, attempt.attemptId);
        setAttempt(loadPlantAttemptId(currentUser.id, PLANT_COLOURS));
      } else setAttempt((current) => ({ ...current, resumed: true }));
      showErrorNotification({ title: 'Could not plant a tree', error });
    },
  });
  const submit = () => {
    savePlantAttemptId(currentUser.id, PLANT_COLOURS, attempt.attemptId);
    plant.mutate({ attemptId: attempt.attemptId });
  };
  const planted = plant.data;
  const path = planted ? privateTreePath(planted.inviteCode) : null;

  return (
    <Modal {...dialog} title="Plant a private tree" radius="md" centered>
      {path ? (
        <Stack gap="md" data-testid="tree-farm-planted">
          <Text>
            Your tree is planted. Send this link to up to 19 friends: only people with it can hang
            ornaments on your tree.
          </Text>
          <CollectionInviteLink
            joinUrl={`${window.location.origin}${path}`}
            ariaLabel="Copy your tree's invite link"
            testId="tree-farm-invite-link"
          />
          <Button component={NextLink} href={path} radius="xl">
            Go to your tree
          </Button>
        </Stack>
      ) : (
        <Stack gap="md">
          <Text>
            A tree for you and up to 19 friends. When its 20 ornaments are hung it ships to the feed
            under your name and counts toward the community goal.
          </Text>
          <Text size="sm" c="dimmed">
            Pay with Blue, Green or Yellow Buzz, in any mix. If the tree fails moderation or has not
            shipped when the event ends, you get the Buzz back.
          </Text>
          {attempt.resumed ? (
            // An earlier plant may have charged and not finished. Its charge may have spent the
            // balance, so the button's balance check would block the retry that continues from it.
            <Button
              onClick={submit}
              loading={plant.isPending}
              radius="xl"
              color="green"
              data-testid="tree-farm-plant-resume"
            >
              {`Finish planting: ${numberWithCommas(PRIVATE_TREE_PRICE)} Buzz, never charged twice`}
            </Button>
          ) : (
            <BuzzTransactionButton
              buzzAmount={PRIVATE_TREE_PRICE}
              exactAccountTypes={PLANT_COLOURS}
              label={`Plant for ${numberWithCommas(PRIVATE_TREE_PRICE)}`}
              loading={plant.isPending}
              onPerformTransaction={submit}
              radius="xl"
              data-testid="tree-farm-plant"
            />
          )}
        </Stack>
      )}
    </Modal>
  );
}
