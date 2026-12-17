import { Button, Text } from '@mantine/core';
import { Menu, Popover } from '~/components/MantineOverlays';
import { IconFlag, IconMessageReport } from '@tabler/icons-react';
import dynamic from 'next/dynamic';
import { useState } from 'react';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { MINOR_REVIEW_UNAVAILABLE } from '~/shared/constants/minor-review.constants';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

// The paid path (Buzz button, payment keys) loads only when the server offers it a price, so it
// stays out of every image menu's bundle.
const PaidMinorReviewMenuItem = dynamic(
  () => import('./OwnerMinorPaid').then((m) => m.PaidMinorReviewMenuItem),
  { ssr: false }
);
const PaidMinorReviewAction = dynamic(
  () => import('./OwnerMinorPaid').then((m) => m.PaidMinorReviewAction),
  { ssr: false }
);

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

  return {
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
  const { confirmFlag, confirmRequest } = useOwnerMinorActions(imageId);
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
  if (data.price) return <PaidMinorReviewMenuItem imageId={imageId} price={data.price} />;
  return (
    <Menu.Item leftSection={<IconMessageReport size={14} stroke={1.5} />} onClick={confirmRequest}>
      Request minor flag review
    </Menu.Item>
  );
}

// The free budget counts the owner's flags that queued an image as well as review requests, over a
// rolling 24 hours.
const freeLimitReachedText = (limit: number) =>
  `You've reached the limit of ${limit} free ${
    limit === 1 ? 'review' : 'reviews'
  } in 24 hours, flags included. Each one frees up 24 hours after you made it.`;

function OwnerMinorReviewPanel({ imageId }: { imageId: number }) {
  const { confirmRequest } = useOwnerMinorActions(imageId);
  const { data } = trpc.image.getOwnerMinorReviewState.useQuery({ id: imageId });
  const price = data?.canRequest ? data.price : undefined;
  return (
    <div className="flex max-w-64 flex-col gap-2">
      <Text size="sm">This image is flagged as showing a minor.</Text>
      {price ? (
        <PaidMinorReviewAction imageId={imageId} price={price} />
      ) : data?.canRequest ? (
        <Button size="xs" onClick={confirmRequest}>
          Request review
        </Button>
      ) : (
        data && (
          <>
            <Button size="xs" disabled>
              Request review
            </Button>
            <Text size="xs" c="dimmed">
              {data.freeLimitReached
                ? freeLimitReachedText(data.freeLimitReached)
                : MINOR_REVIEW_UNAVAILABLE}
            </Text>
          </>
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
