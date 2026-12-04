import { openDialog } from '~/components/Dialog/openDialog';
import type { UserProfileEditModalProps } from '~/components/Modals/UserProfileEditModal';

export function openUserProfileEditModal(props?: UserProfileEditModalProps) {
  openDialog(() => import('~/components/Modals/UserProfileEditModal'), props);
}
