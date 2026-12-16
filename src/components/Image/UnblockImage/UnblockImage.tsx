import { trpc } from '~/utils/trpc';
import { showErrorNotification } from '~/utils/notifications';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { applyUnblock } from '~/components/Image/UnblockImage/unblockModeration';

export function UnblockImage({
  children,
  imageId,
  onSuccess,
  skipConfirm,
  closeOnConfirm = false,
  onUnblock,
}: {
  imageId: number;
  children: ({
    onClick,
    isLoading,
  }: {
    onClick: () => void;
    isLoading: boolean;
  }) => React.ReactElement;
  onSuccess?: (imageId: number) => void;
  skipConfirm?: boolean;
  closeOnConfirm?: boolean;
  onUnblock?: (imageId: number) => void;
}) {
  const currentUser = useCurrentUser();
  const { mutate, isPending: isLoading } = trpc.image.moderate.useMutation({
    async onSuccess(counts, { ids: [id] }) {
      if (applyUnblock(imageId, counts)) await onSuccess?.(id);
      dialogStore.closeById('unblock-confirm');
    },
    onError(error: any) {
      showErrorNotification({ error: new Error(error.message) });
    },
  });
  if (!currentUser?.isModerator) return null;
  const onClick = () => {
    if (skipConfirm) {
      mutate({ ids: [imageId], reviewAction: 'unblock' });
    } else {
      openConfirm({
        id: 'unblock-confirm',
        title: 'Unblock image',
        message: 'Are you sure you want to unblock this image?',
        labels: { cancel: `Cancel`, confirm: `Yes, I am sure` },
        closeOnConfirm,
        onConfirm: () => {
          mutate({ ids: [imageId], reviewAction: 'unblock' });
          onUnblock?.(imageId);
        },
      });
    }
  };

  return children({ onClick, isLoading });
}
