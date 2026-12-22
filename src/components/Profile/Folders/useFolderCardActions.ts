import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { openFolderEditModal } from '~/components/Dialog/triggers/folder-edit';
import { rowsWithFolderToggled } from '~/components/Profile/Folders/folder-rows';
import type { FolderCardActions } from '~/components/Profile/Folders/FolderCard';
import type { FolderRowSchema } from '~/server/schema/profile-folders.schema';
import type { ProfileFolderRow } from '~/server/services/profile-folders.service';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

export function useFolderCardActions({
  user,
  rows,
  storedRows,
}: {
  user: { id: number; username: string };
  rows: ProfileFolderRow[];
  storedRows: FolderRowSchema[] | null;
}): FolderCardActions {
  const utils = trpc.useUtils();
  // The overview holds the Folders tab count, which a delete or a hide moves.
  const refresh = () =>
    Promise.all([
      utils.profileFolders.getAll.invalidate({ userId: user.id }),
      utils.userProfile.overview.invalidate({ username: user.username }),
    ]);
  const setRows = trpc.profileFolders.setRows.useMutation({
    onSuccess: refresh,
    onError: (error) =>
      showErrorNotification({
        title: 'Could not update the folder',
        error: new Error(error.message),
      }),
  });
  const remove = trpc.collection.delete.useMutation({
    onSuccess: async () => {
      await refresh();
      showSuccessNotification({ message: 'Folder deleted' });
    },
    onError: (error) =>
      showErrorNotification({
        title: 'Could not delete the folder',
        error: new Error(error.message),
      }),
  });

  return {
    onEdit: (folder) => openFolderEditModal({ folder, user }),
    onToggleHidden: (folder) => {
      const next = rowsWithFolderToggled(rows, folder);
      setRows.mutate({ rows: next, ...(storedRows ? { ifUnchangedFrom: storedRows } : {}) });
    },
    onDelete: (folder) =>
      openConfirm({
        title: `Delete ${folder.name}?`,
        message:
          'The folder goes away for good. What was in it stays on your account and anywhere else you put it.',
        labels: { cancel: 'Cancel', confirm: 'Delete folder' },
        confirmProps: { color: 'red' },
        onConfirm: () => remove.mutateAsync({ id: folder.id }),
      }),
  };
}
