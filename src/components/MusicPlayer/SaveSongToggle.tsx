import { IconHeart, IconHeartFilled } from '@tabler/icons-react';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

export const saveSongLabel = (saved: boolean) =>
  saved ? 'Remove from Liked Songs' : 'Add to Liked Songs';

/** Liked Songs' heart. A save toggle, not a reaction. */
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

/** Renders nothing unless the viewer may save songs: signed in, with the `music` flag or a moderator. */
export function SaveSongToggle({
  songId,
  notify = false,
  children,
}: {
  songId: number;
  /** Toast on success, for a surface that closes after the click and shows no saved state. */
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
    onMutate: async ({ id, setTo }) => {
      await queryUtils.user.getBookmarkedSongs.cancel();
      const previous = queryUtils.user.getBookmarkedSongs.getData() ?? [];
      const rest = previous.filter((x) => x !== id);
      queryUtils.user.getBookmarkedSongs.setData(undefined, () => (setTo ? [id, ...rest] : rest));
      return { previous };
    },
    onError: (error, _input, context) => {
      queryUtils.user.getBookmarkedSongs.setData(undefined, context?.previous);
      showErrorNotification({
        title: 'Could not update Liked Songs',
        error: new Error(error.message),
      });
    },
    onSuccess: (_data, { setTo }) => {
      if (!notify) return;
      showSuccessNotification({
        message: setTo ? 'Added to Liked Songs' : 'Removed from Liked Songs',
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
  const saved = !!savedIds?.includes(songId);
  return (
    <>
      {children({
        saved,
        toggle: () => {
          if (!isLoading) mutate({ id: songId, setTo: !saved });
        },
        isLoading,
      })}
    </>
  );
}
