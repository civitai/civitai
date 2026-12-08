import { Text } from '@mantine/core';
import { Menu } from '~/components/MantineOverlays';
import { IconMessageReport } from '@tabler/icons-react';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import {
  paymentIntentKey,
  settlePaymentIntentKey,
  submissionIntent,
} from '~/components/Buzz/payment-intent-keys';
import { useAvailableBuzz } from '~/components/Buzz/useAvailableBuzz';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

function usePaidMinorReview(imageId: number) {
  const utils = trpc.useUtils();
  // One key per image's paid request, held across a failure that may have charged the fee, so
  // sending it again is the same request, charged once.
  const intent = submissionIntent('minor-review', { imageId });
  const paidRequest = trpc.image.requestPaidMinorReview.useMutation({
    onSuccess: async (_, input) => {
      settlePaymentIntentKey(intent, input.idempotencyKey);
      await utils.image.getOwnerMinorReviewState.invalidate({ id: imageId });
      showSuccessNotification({
        message: 'A moderator will review the minor flag. If they clear it, the Buzz is refunded.',
      });
    },
    onError: (error, input) => {
      settlePaymentIntentKey(intent, input.idempotencyKey, error);
      showErrorNotification({ error: new Error(error.message) });
    },
  });

  return {
    pending: paidRequest.isPending,
    confirm: (price: number) =>
      openConfirm({
        title: 'Request a review of the minor flag',
        message: `You have used today's free review requests. This request charges ${price} Buzz now. The Buzz is refunded only if a moderator approves the request and clears the flag, or if no moderator rules on it within 14 days while the image is still up. If a moderator keeps the flag, the Buzz is not refunded. The flag stays on until they decide, and the image is hidden from others while pending review.`,
        labels: { cancel: 'Cancel', confirm: `Request review (${price} Buzz)` },
        onConfirm: async () =>
          await paidRequest.mutateAsync({ id: imageId, idempotencyKey: paymentIntentKey(intent) }),
      }),
  };
}

export function PaidMinorReviewMenuItem({ imageId, price }: { imageId: number; price: number }) {
  const { confirm } = usePaidMinorReview(imageId);
  return (
    <Menu.Item
      leftSection={<IconMessageReport size={14} stroke={1.5} />}
      onClick={() => confirm(price)}
    >
      {`Request minor flag review (${price} Buzz)`}
    </Menu.Item>
  );
}

export function PaidMinorReviewAction({ imageId, price }: { imageId: number; price: number }) {
  const { confirm, pending } = usePaidMinorReview(imageId);
  const [mainBuzzType] = useAvailableBuzz();
  return (
    <>
      <Text size="xs" c="dimmed">
        You have used today&apos;s free review requests. This one costs {price} Buzz, refunded only
        if a moderator approves it.
      </Text>
      <BuzzTransactionButton
        size="xs"
        buzzAmount={price}
        label="Request review"
        accountTypes={[mainBuzzType]}
        loading={pending}
        onPerformTransaction={() => confirm(price)}
        showPurchaseModal
      />
    </>
  );
}
