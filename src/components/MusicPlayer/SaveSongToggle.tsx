import { IconHeart, IconHeartFilled } from '@tabler/icons-react';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

export const saveSongLabel = (saved: boolean) =>
  saved ? 'Remove from Liked Songs' : 'Add to Liked Songs';

/** Liked Songs' heart: outline, or filled once saved. Not a reaction. */
export function SongHeartIcon({
  saved,
  size,
  stroke,
}: {
  saved: boolean;
  size: number;
  stroke?: number;
}) {
  return saved ? <IconHeartFilled size={size} /> : <IconHeart size={size} stroke={stroke} />;
}

/**
 * Adds a song to the viewer's Liked Songs or takes it out. Renders nothing for a viewer who may not
 * save songs: signed out, or without the `music` flag and not a moderator.
 */
export function SaveSongToggle({
  songId,
  notify = false,
  children,
}: {
  songId: number;
  /** Confirm with a toast, for a surface that shows no saved state once the action is done (a menu). */
  notify?: boolean;
  children: (args: { saved: boolean; toggle: () => void; isLoading: boolean }) => React.ReactNode;
}) {
  const currentUser = useCurrentUser();
  const music = !!useOptionalFeatureFlags()?.music;
  const canSave = !!currentUser && (music || !!currentUser.isModerator);
  const queryUtils = trpc.useUtils();
  const { data: savedIds } = trpc.user.getBookmarkedSongs.useQuery(undefined, {
    enabled: canSave,
  });

  const { mutate, isPending } = trpc.user.toggleBookmarkedSong.useMutation({
    onMutate: async ({ id }) => {
      await queryUtils.user.getBookmarkedSongs.cancel();
      const previous = queryUtils.user.getBookmarkedSongs.getData() ?? [];
      queryUtils.user.getBookmarkedSongs.setData(undefined, () =>
        previous.includes(id) ? previous.filter((x) => x !== id) : [id, ...previous]
      );
      return { previous };
    },
    onError: (error, _input, context) => {
      queryUtils.user.getBookmarkedSongs.setData(undefined, context?.previous);
      showErrorNotification({
        title: 'Could not update Liked Songs',
        error: new Error(error.message),
      });
    },
    onSuccess: (_data, { id }, context) => {
      if (!notify) return;
      showSuccessNotification({
        message: context?.previous.includes(id)
          ? 'Removed from Liked Songs'
          : 'Added to Liked Songs',
      });
    },
    onSettled: async () => {
      await Promise.all([
        queryUtils.collection.getUserCollectionItemsByItem.invalidate(),
        queryUtils.image.getInfinite.invalidate(),
      ]);
    },
  });

  if (!canSave) return null;
  // The server flips whatever is stored, so a click before the list arrives would undo a saved song.
  const isLoading = isPending || savedIds === undefined;
  return children({
    saved: !!savedIds?.includes(songId),
    toggle: () => {
      if (!isLoading) mutate({ id: songId });
    },
    isLoading,
  });
}
