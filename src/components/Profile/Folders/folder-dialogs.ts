import { openDialog } from '~/components/Dialog/openDialog';
import type { AddToFolderModalProps } from '~/components/Profile/Folders/AddToFolderModal';
import type { FolderEditModalProps } from '~/components/Profile/Folders/FolderEditModal';
import type { ManageFoldersModalProps } from '~/components/Profile/Folders/ManageFoldersModal';

export const openFolderEditModal = (props: FolderEditModalProps) =>
  openDialog(() => import('~/components/Profile/Folders/FolderEditModal'), props);

export const openManageFoldersModal = (props: ManageFoldersModalProps) =>
  openDialog(() => import('~/components/Profile/Folders/ManageFoldersModal'), props);

export const openAddToFolderModal = (props: AddToFolderModalProps) =>
  openDialog(() => import('~/components/Profile/Folders/AddToFolderModal'), props);
