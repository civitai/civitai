import { Button, Group, List, Modal, Stack, Text, Textarea } from '@mantine/core';
import { useState } from 'react';
import { GENERATION_DISPUTE_NOTE_MAX } from '@civitai/shared/generation-dispute';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { pluralize } from '~/shared/utils/pluralize';

export type GenerationDisputeModalProps = {
  workflowId: string;
  /** How many of the request's outputs are hidden. */
  hiddenCount: number;
  /** The request was paid with green Buzz: mature results stay hidden on this site even if released. */
  greenPaid: boolean;
  /** Disputes left today before this one, and the daily cap; unknown when the read failed. */
  remaining: number | null;
  limit: number | null;
};

export default function GenerationDisputeModal({
  workflowId,
  hiddenCount,
  greenPaid,
  remaining,
  limit,
}: GenerationDisputeModalProps) {
  const dialog = useDialogContext();
  const utils = trpc.useUtils();
  const [note, setNote] = useState('');

  const mutation = trpc.orchestrator.fileGenerationDispute.useMutation({
    onSuccess: async () => {
      await utils.orchestrator.getGenerationDisputes.invalidate();
      showSuccessNotification({
        title: 'Dispute filed',
        message: 'A moderator will review the whole request.',
      });
      dialog.onClose();
    },
    onError: (error) =>
      showErrorNotification({
        title: 'Could not file the dispute',
        error: new Error(error.message),
      }),
  });

  return (
    <Modal {...dialog} title="Dispute this block" size="md">
      <Stack gap="md">
        <Text size="sm">
          A moderator will review <b>{pluralize(hiddenCount, 'hidden output')}</b> from this
          request, alongside the outputs that were shown.
        </Text>
        <List size="sm" spacing={4}>
          <List.Item>
            If the block was wrong, the output is rated again and released, and the Buzz for the
            request is refunded.
          </List.Item>
          <List.Item>If the block stands, you&apos;ll be told why.</List.Item>
          {greenPaid && (
            <List.Item>
              Results rated mature that were paid with green Buzz stay hidden on this site, even if
              released.
            </List.Item>
          )}
        </List>
        <Stack gap={4}>
          <Textarea
            label="Anything the moderator should know? (optional)"
            placeholder="For example: it's a dig site, nothing explicit."
            value={note}
            onChange={(e) => setNote(e.currentTarget.value.slice(0, GENERATION_DISPUTE_NOTE_MAX))}
            minRows={3}
            autosize
          />
          <Text size="xs" c="dimmed" ta="right">
            {note.length} / {GENERATION_DISPUTE_NOTE_MAX}
          </Text>
        </Stack>
        {remaining !== null && limit !== null && (
          <Text size="xs" c="dimmed">
            Disputes left today: {remaining} of {limit}.{' '}
            {remaining <= 1
              ? 'This is your last dispute today.'
              : `${remaining - 1} left after this.`}
          </Text>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={dialog.onClose}>
            Cancel
          </Button>
          <Button
            loading={mutation.isPending}
            onClick={() =>
              mutation.mutate({ workflowId, note: note.trim() ? note.trim() : undefined })
            }
          >
            Submit dispute
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
