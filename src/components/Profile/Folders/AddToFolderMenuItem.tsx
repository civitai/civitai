import { IconFolderPlus } from '@tabler/icons-react';
import { Menu } from '~/components/MantineOverlays';
import { openAddToFolderModal } from '~/components/Profile/Folders/folder-dialogs';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { FolderItemType } from '~/server/services/profile-folder-guard';

/** "Add to folder" for one of the owner's own images, models or articles; folders live on the redesigned profile. */
export function AddToFolderMenuItem({ type, id }: { type: FolderItemType; id: number }) {
  const features = useFeatureFlags();
  if (!features.profileRedesign || !features.profileFolders) return null;
  return (
    <Menu.Item
      leftSection={<IconFolderPlus size={14} stroke={1.5} />}
      onClick={() => openAddToFolderModal({ type, id })}
    >
      Add to folder
    </Menu.Item>
  );
}
