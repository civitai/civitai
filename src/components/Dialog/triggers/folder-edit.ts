import { openDialog } from '~/components/Dialog/openDialog';
import type { FolderEditModalProps } from '~/components/Profile/Folders/FolderEditModal';

export function openFolderEditModal(props: FolderEditModalProps) {
  openDialog(() => import('~/components/Profile/Folders/FolderEditModal'), props);
}
