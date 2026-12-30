import { IconFolderPlus } from '@tabler/icons-react';
import { Menu } from '~/components/MantineOverlays';
import { openDialog } from '~/components/Dialog/openDialog';
import { isProfileFoldersEnabled } from '~/components/Profile/Folders/useProfileFolders';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { FolderItemType } from '~/server/services/profile-folder-guard';

/** "Add to folder" for one of the owner's own images, models, articles or posts; folders live on the redesigned profile. */
export function AddToFolderMenuItem({ type, id }: { type: FolderItemType; id: number }) {
  const features = useFeatureFlags();
  if (!isProfileFoldersEnabled(features)) return null;
  return (
    <Menu.Item
      leftSection={<IconFolderPlus size={14} stroke={1.5} />}
      onClick={() =>
        openDialog(() => import('~/components/Profile/Folders/AddToFolderModal'), { type, id })
      }
    >
      {/* A post's card also carries its image's own "Add to folder". */}
      {type === 'Post' ? 'Add post to folder' : 'Add to folder'}
    </Menu.Item>
  );
}
