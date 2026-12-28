import { useMemo } from 'react';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

/** Folders live on the redesigned profile, so they need both flags. */
export function isProfileFoldersEnabled(features: {
  profileRedesign?: boolean;
  profileFolders?: boolean;
}) {
  return !!features.profileRedesign && !!features.profileFolders;
}

/**
 * The signed-in user's folders, hidden ones included (they still take items); null when folders
 * are off or nobody is signed in.
 */
export function useOwnProfileFolders() {
  const enabled = isProfileFoldersEnabled(useFeatureFlags());
  const userId = useCurrentUser()?.id;
  const { data, isLoading, isError } = trpc.profileFolders.getAll.useQuery(
    { userId: userId ?? 0 },
    { enabled: enabled && !!userId }
  );
  const folders = useMemo(
    () => data?.rows.flatMap((row) => row.folders.map(({ id, name }) => ({ id, name }))) ?? [],
    [data]
  );
  return enabled && userId ? { folders, loading: isLoading, failed: isError } : null;
}

/** Creates one of the caller's folders and refreshes what lists or counts them. */
export function useCreateProfileFolder({
  onCreated,
}: {
  onCreated?: (folder: { id: number; name: string }) => unknown;
} = {}) {
  const utils = trpc.useUtils();
  const userId = useCurrentUser()?.id;
  return trpc.profileFolders.create.useMutation({
    onSuccess: async (folder) => {
      await onCreated?.(folder);
      await Promise.all([
        userId && utils.profileFolders.getAll.invalidate({ userId }),
        // Holds the Folders tab count.
        utils.userProfile.overview.invalidate(),
      ]);
    },
    onError: (error) =>
      showErrorNotification({
        title: 'Could not create the folder',
        error: new Error(error.message),
      }),
  });
}
