import { Stack, Text } from '@mantine/core';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { numberWithCommas } from '~/utils/number-helpers';

export function confirmDeleteItem(
  { title, purchases, consequence }: { title: string; purchases: number; consequence: string },
  onConfirm: () => void
) {
  openConfirm({
    title: 'Delete shop item',
    message: (
      <Stack gap="xs">
        <Text size="sm">
          Permanently delete <strong>{title}</strong>? This can&apos;t be undone {consequence}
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
