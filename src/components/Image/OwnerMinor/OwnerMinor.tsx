import { Button, Text } from '@mantine/core';
import { Menu, Popover } from '~/components/MantineOverlays';
import { IconFlag, IconMessageReport } from '@tabler/icons-react';
import { useState } from 'react';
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

function useOwnerMinorActions(imageId: number) {
  const utils = trpc.useUtils();
  const onError = (error: { message: string }) =>
    showErrorNotification({ error: new Error(error.message) });
  const invalidate = () => utils.image.getOwnerMinorReviewState.invalidate({ id: imageId });

  const flag = trpc.image.ownerFlagMinor.useMutation({
    onSuccess: async () => {
      await invalidate();
      showSuccessNotification({ message: 'This image is now flagged as showing a minor.' });
    },
    onError,
  });
  const request = trpc.image.requestMinorReview.useMutation({
    onSuccess: async () => {
      await invalidate();
      showSuccessNotification({ message: 'A moderator will review the minor flag.' });
    },
    onError,
  });

  // One key per image's paid request, held across a failure that may have charged the fee, so
  // sending it again is the same request, charged once.
  const intent = submissionIntent('minor-review', { imageId });
  const paidRequest = trpc.image.requestPaidMinorReview.useMutation({
    onSuccess: async (_, input) => {
      settlePaymentIntentKey(intent, input.idempotencyKey);
      await invalidate();
      showSuccessNotification({
        message: 'A moderator will review the minor flag. If they clear it, the Buzz is refunded.',
      });
    },
    onError: (error, input) => {
      settlePaymentIntentKey(intent, input.idempotencyKey, error);
      onError(error);
    },
  });
  const sendPaidRequest = () =>
    paidRequest.mutateAsync({ id: imageId, idempotencyKey: paymentIntentKey(intent) });

  return {
    paidRequestPending: paidRequest.isPending,
    confirmPaidRequest: (price: number) =>
      openConfirm({
        title: 'Request a review of the minor flag',
        message: `You have used today's free review requests. This request charges ${price} Buzz now. The Buzz is refunded only if a moderator approves the request and clears the flag, or if no moderator rules on it within 14 days while the image is still up. If a moderator keeps the flag, the Buzz is not refunded. The flag stays on until they decide, and the image is hidden from others while pending review.`,
        labels: { cancel: 'Cancel', confirm: `Request review (${price} Buzz)` },
        onConfirm: async () => await sendPaidRequest(),
      }),
    confirmFlag: () =>
      openConfirm({
        title: 'Flag as showing a minor',
        message:
          "Only a moderator can remove this flag; you can't. Some images are hidden from others while pending review.",
        labels: { cancel: 'Cancel', confirm: 'Flag as minor' },
        onConfirm: async () => await flag.mutateAsync({ id: imageId }),
      }),
    confirmRequest: () =>
      openConfirm({
        title: 'Request a review of the minor flag',
        message:
          'A moderator will review the flag. It stays on until they decide, and the image is hidden from others while pending review.',
        labels: { cancel: 'Cancel', confirm: 'Request review' },
        onConfirm: async () => await request.mutateAsync({ id: imageId }),
      }),
  };
}

/** The owner's own items in an image's menu. */
export function OwnerMinorMenuItems({ imageId, minor }: { imageId: number; minor: boolean }) {
  const { confirmFlag, confirmRequest, confirmPaidRequest } = useOwnerMinorActions(imageId);
  // Fail closed: no button unless the server says the image can be sent for review.
  const { data } = trpc.image.getOwnerMinorReviewState.useQuery(
    { id: imageId },
    { enabled: minor }
  );

  if (!minor)
    return (
      <Menu.Item leftSection={<IconFlag size={14} stroke={1.5} />} onClick={confirmFlag}>
        Flag as minor
      </Menu.Item>
    );
  if (!data?.canRequest) return null;
  const { price } = data;
  return (
    <Menu.Item
      leftSection={<IconMessageReport size={14} stroke={1.5} />}
      onClick={price ? () => confirmPaidRequest(price) : confirmRequest}
    >
      {price ? `Request minor flag review (${price} Buzz)` : 'Request minor flag review'}
    </Menu.Item>
  );
}

function OwnerMinorReviewPanel({ imageId }: { imageId: number }) {
  const { confirmRequest, confirmPaidRequest, paidRequestPending } = useOwnerMinorActions(imageId);
  const [mainBuzzType] = useAvailableBuzz();
  const { data } = trpc.image.getOwnerMinorReviewState.useQuery({ id: imageId });
  const price = data?.canRequest ? data.price : undefined;
  return (
    <div className="flex max-w-64 flex-col gap-2">
      <Text size="sm">This image is flagged as showing a minor.</Text>
      {price ? (
        <>
          <Text size="xs" c="dimmed">
            You have used today&apos;s free review requests. This one costs {price} Buzz, refunded
            only if a moderator approves it.
          </Text>
          <BuzzTransactionButton
            size="xs"
            buzzAmount={price}
            label="Request review"
            accountTypes={[mainBuzzType]}
            loading={paidRequestPending}
            onPerformTransaction={() => confirmPaidRequest(price)}
            showPurchaseModal
          />
        </>
      ) : (
        data?.canRequest && (
          <Button size="xs" onClick={confirmRequest}>
            Request review
          </Button>
        )
      )}
    </div>
  );
}

/** The owner's "Minor" badge: opens the review request. */
export function OwnerMinorFlagLabel({
  imageId,
  children,
}: {
  imageId: number;
  children: React.ReactElement;
}) {
  const [opened, setOpened] = useState(false);
  // The badge sits inside a clickable guard; keep clicks here from reaching it.
  const stop = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <Popover opened={opened} onChange={setOpened} withArrow shadow="md">
      <Popover.Target>
        <span
          role="button"
          tabIndex={0}
          className="inline-flex h-full items-stretch"
          onClick={(e) => {
            stop(e);
            setOpened((o) => !o);
          }}
        >
          {children}
        </span>
      </Popover.Target>
      <Popover.Dropdown onClick={stop}>
        {opened && <OwnerMinorReviewPanel imageId={imageId} />}
      </Popover.Dropdown>
    </Popover>
  );
}
