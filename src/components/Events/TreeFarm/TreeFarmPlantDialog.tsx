import { Button, Modal, Stack, Text } from '@mantine/core';
import { useState } from 'react';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { CollectionInviteLink } from '~/components/Collections/CollectionInviteLink';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { NextLink } from '~/components/NextLink/NextLink';
import { showErrorNotification } from '~/utils/notifications';
import { numberWithCommas } from '~/utils/number-helpers';
import { PRIVATE_TREE_PRICE } from '~/shared/constants/treefarm2026.constants';
import { trpc } from '~/utils/trpc';
import { privateTreePath } from './tree-farm.utils';

/** Pays for a private tree and hands back its invite link. */
export default function TreeFarmPlantDialog() {
  const dialog = useDialogContext();
  // One key per open dialog: a retry after a lost response is charged once, not twice.
  const [attemptId] = useState(() => crypto.randomUUID());
  const plant = trpc.treeFarm.plantPrivate.useMutation({
    onError: (error) => showErrorNotification({ title: 'Could not plant a tree', error }),
  });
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
          <BuzzTransactionButton
            buzzAmount={PRIVATE_TREE_PRICE}
            exactAccountTypes={['blue', 'green', 'yellow']}
            label={`Plant for ${numberWithCommas(PRIVATE_TREE_PRICE)}`}
            loading={plant.isPending}
            onPerformTransaction={() => plant.mutate({ attemptId })}
            radius="xl"
            data-testid="tree-farm-plant"
          />
        </Stack>
      )}
    </Modal>
  );
}
