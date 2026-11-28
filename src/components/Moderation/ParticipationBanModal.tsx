import { Button, Modal, Stack, Text, Textarea } from '@mantine/core';
import { IconBan, IconTrashOff } from '@tabler/icons-react';
import { useState } from 'react';
import { CreatorCard } from '~/components/CreatorCard/CreatorCard';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { QuickSearchDropdown } from '~/components/Search/QuickSearchDropdown';
import type { SearchIndexDataMap } from '~/components/Search/search.utils2';
import { showErrorNotification } from '~/utils/notifications';
import { CONTEST_BANNED_QUERY } from '~/components/Moderation/participation-ban.query';
import { trpc } from '~/utils/trpc';

type QuickSearchUserType = SearchIndexDataMap['users'][number];

export default function ParticipationBanModal({ liftUserId }: { liftUserId?: number }) {
  const dialog = useDialogContext();

  const [selectedUser, setSelectedUser] = useState<QuickSearchUserType | null>(null);
  const [reason, setReason] = useState('');
  const queryUtils = trpc.useUtils();
  const userId = liftUserId ?? selectedUser?.id;

  const toggleBanMutation = trpc.user.toggleBan.useMutation({
    async onSuccess() {
      await queryUtils.user.getAll.invalidate(CONTEST_BANNED_QUERY);
      dialog.onClose();
    },
    onError(error) {
      showErrorNotification({ error: new Error(error.message) });
    },
  });

  const onSubmit = () => {
    if (!userId || !reason.trim()) return;
    toggleBanMutation.mutate({
      id: userId,
      type: 'contest',
      setTo: !liftUserId,
      detailsInternal: reason.trim(),
    });
  };

  return (
    <Modal {...dialog} size="sm" withCloseButton={false} radius="md">
      <Stack>
        <Stack gap="xs">
          <Text size="md" fw={500}>
            {liftUserId ? 'Lift participation ban' : 'Select user to ban'}
          </Text>
          {!liftUserId && (
            <>
              <Text size="sm" c="dimmed">
                Banning is immediate. The user cannot enter or judge contests, challenges or
                crucibles, create them, earn event points or appear on leaderboards until the ban is
                lifted. Points and results from before the ban stand.
              </Text>

              <QuickSearchDropdown
                disableInitialSearch
                supportedIndexes={['users']}
                onItemSelected={(_entity, item) => {
                  setSelectedUser(item as QuickSearchUserType);
                }}
                dropdownItemLimit={25}
                showIndexSelect={false}
                startingIndex="users"
                placeholder="Select user"
              />
            </>
          )}
        </Stack>

        {selectedUser && <CreatorCard user={selectedUser} withActions={false} />}

        <Textarea
          label="Reason"
          description="Recorded in the moderation log. The user does not see it."
          value={reason}
          onChange={(event) => setReason(event.currentTarget.value)}
          autosize
          minRows={2}
          required
        />

        <Button
          color={liftUserId ? 'blue' : 'red'}
          leftSection={liftUserId ? <IconTrashOff size={14} /> : <IconBan size={14} />}
          disabled={!userId || !reason.trim()}
          loading={toggleBanMutation.isPending}
          onClick={onSubmit}
        >
          {liftUserId ? 'Lift ban' : 'Ban this user'}
        </Button>
      </Stack>
    </Modal>
  );
}
