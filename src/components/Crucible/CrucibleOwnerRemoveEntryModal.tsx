import { Button, Group, Select, Stack, Text, Textarea } from '@mantine/core';
import { useState } from 'react';
import { openContentDialog } from '~/components/Dialog/Common/ContentDialog';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import {
  CRUCIBLE_OWNER_REMOVAL_CAP,
  CRUCIBLE_OWNER_REMOVAL_NOTE_MAX_LENGTH,
  crucibleOwnerRemovalReasons,
  type CrucibleOwnerRemovalReason,
} from '~/utils/crucible-helpers';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import type { CrucibleReviewCheck } from '~/shared/constants/crucible.constants';
import { trpc } from '~/utils/trpc';

const reasonOptions = Object.entries(crucibleOwnerRemovalReasons).map(([value, label]) => ({
  value,
  label,
}));

function OwnerRemoveEntryForm({
  crucibleId,
  entryId,
  entrantName,
  entryFee,
  removalsLeft,
  flaggedCheck,
}: {
  crucibleId: number;
  entryId: number;
  entrantName?: string | null;
  entryFee: number;
  removalsLeft: number;
  /** Removing from the check review queue: no cap, and the queue's own procedure. */
  flaggedCheck?: CrucibleReviewCheck;
}) {
  const { onClose } = useDialogContext();
  const utils = trpc.useUtils();
  const [reason, setReason] = useState<CrucibleOwnerRemovalReason | null>(null);
  const [note, setNote] = useState('');

  const mutationOptions = {
    onSuccess: (result: { refundedAmount: number }) => {
      showSuccessNotification({
        title: 'Entry removed',
        message: result.refundedAmount
          ? `${result.refundedAmount.toLocaleString()} Buzz refunded to the entrant.`
          : 'It was a free entry, so there was nothing to refund.',
      });
      onClose();
    },
    onError: (error: { message: string }) =>
      showErrorNotification({ title: 'Could not remove entry', error: new Error(error.message) }),
    // The count moves even when the removal fails on the cap, so refresh either way.
    onSettled: () => {
      utils.crucible.getById.invalidate({ id: crucibleId });
      utils.crucible.getEntries.invalidate({ crucibleId });
      if (flaggedCheck) utils.crucible.getFlaggedEntries.invalidate({ crucibleId });
    },
  };
  const ownerRemove = trpc.crucible.ownerRemoveEntry.useMutation(mutationOptions);
  const queueRemove = trpc.crucible.reviewFlaggedEntry.useMutation(mutationOptions);
  const isPending = ownerRemove.isPending || queueRemove.isPending;
  const submit = (input: { reason: CrucibleOwnerRemovalReason; note?: string }) =>
    flaggedCheck
      ? queueRemove.mutate({ entryId, check: flaggedCheck, decision: 'remove', ...input })
      : ownerRemove.mutate({ entryId, ...input });

  const capped = !flaggedCheck && removalsLeft === 0;
  const noteRequired = reason === 'other';
  const canSubmit = !capped && !!reason && (!noteRequired || !!note.trim());

  return (
    <Stack gap="sm">
      <Text size="sm">
        Remove {entrantName ? `${entrantName}'s` : 'this'} entry?{' '}
        {entryFee > 0
          ? 'Their entry fee is refunded.'
          : 'It was a free entry, so there is nothing to refund.'}{' '}
        They are told you removed it, and why. This can&apos;t be undone.
      </Text>
      <Select
        label="Reason"
        placeholder="Why are you removing it?"
        data={reasonOptions}
        value={reason}
        onChange={(value) => setReason(value as CrucibleOwnerRemovalReason | null)}
        allowDeselect={false}
        comboboxProps={{ withinPortal: true, zIndex: 500 }}
        disabled={capped}
        withAsterisk
      />
      {noteRequired && (
        <Textarea
          label="Tell them why"
          value={note}
          onChange={(event) => setNote(event.currentTarget.value)}
          maxLength={CRUCIBLE_OWNER_REMOVAL_NOTE_MAX_LENGTH}
          autosize
          minRows={2}
          withAsterisk
        />
      )}
      {!flaggedCheck && (
        <Text size="sm" c={capped ? 'red' : 'dimmed'}>
          {capped
            ? `You've used all ${CRUCIBLE_OWNER_REMOVAL_CAP} removals for this crucible. Ask a moderator to remove any other entries.`
            : `${removalsLeft} of ${CRUCIBLE_OWNER_REMOVAL_CAP} removals left for this crucible.`}
        </Text>
      )}
      <Group justify="flex-end">
        <Button variant="default" onClick={() => onClose()}>
          Keep it
        </Button>
        <Button
          color="red"
          disabled={!canSubmit}
          loading={isPending}
          onClick={() => reason && submit({ reason, note: noteRequired ? note.trim() : undefined })}
        >
          Remove entry
        </Button>
      </Group>
    </Stack>
  );
}

export const openCrucibleOwnerRemoveEntryModal = (
  props: Parameters<typeof OwnerRemoveEntryForm>[0]
) =>
  openContentDialog({
    title: 'Remove entry',
    centered: true,
    children: <OwnerRemoveEntryForm {...props} />,
  });
