import { Stack, Text } from '@mantine/core';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { numberWithCommas } from '~/utils/number-helpers';

type ConfirmTarget = { title: string; purchases: number };

// Same warning as the creator-side manage table: purchase records/totals are
// lost, buyers keep their cosmetics, nothing is refunded.
export function confirmDeleteItem({ title, purchases }: ConfirmTarget, onConfirm: () => void) {
  openConfirm({
    title: 'Delete shop item',
    message: (
      <Stack gap="xs">
        <Text size="sm">
          Permanently delete <strong>{title}</strong>? This can&apos;t be undone and removes it from
          every shop that lists it.
        </Text>
        {purchases > 0 && (
          <Text size="sm" c="red">
            This item has <strong>{numberWithCommas(purchases)}</strong> sale
            {purchases === 1 ? '' : 's'}. Its purchase records and sales totals will be permanently
            lost. Buyers keep the cosmetics they purchased — no refunds are issued.
          </Text>
        )}
      </Stack>
    ),
    labels: { confirm: 'Delete', cancel: 'Cancel' },
    confirmProps: { color: 'red' },
    onConfirm,
  });
}

// Takedown is the IP/TOS path: unlike Delete it refunds every buyer, reverses
// the creator's earnings and strips the cosmetic from everyone who owns it.
export function confirmTakedownItem({ title, purchases }: ConfirmTarget, onConfirm: () => void) {
  openConfirm({
    title: 'Take down shop item',
    message: (
      <Stack gap="xs">
        <Text size="sm">
          Remove <strong>{title}</strong> from sale, refund all{' '}
          <strong>{numberWithCommas(purchases)}</strong> buyer{purchases === 1 ? '' : 's'}, take
          back the Buzz the seller was paid for those sales, and delete the cosmetic from every
          account that owns or has it equipped.
        </Text>
        <Text size="sm" c="dimmed">
          The creator&apos;s submission fee is not refunded. This can&apos;t be undone — the item
          can&apos;t be restored to sale afterwards.
        </Text>
      </Stack>
    ),
    labels: { confirm: 'Take down', cancel: 'Cancel' },
    confirmProps: { color: 'red' },
    onConfirm,
  });
}

// Runs the same takedown again: it pays only refunds still owed, and strips the cosmetic from
// anyone who got it since.
export function confirmRetryTakedown(
  { title }: Pick<ConfirmTarget, 'title'>,
  onConfirm: () => void
) {
  openConfirm({
    title: 'Retry takedown',
    message: (
      <Text size="sm">
        Finish the takedown of <strong>{title}</strong>: refund any buyer or box opener it still
        owes, then remove the cosmetic again. Nobody already refunded is paid twice.
      </Text>
    ),
    labels: { confirm: 'Retry takedown', cancel: 'Cancel' },
    confirmProps: { color: 'red' },
    onConfirm,
  });
}
