import { IconHeart, IconHeartFilled } from '@tabler/icons-react';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { CollectionType } from '~/shared/utils/prisma/enums';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

export const saveSongLabel = (saved: boolean) =>
  saved ? 'Remove from Liked Songs' : 'Add to Liked Songs';

/** Liked Songs' heart: outline, or filled once saved. Not a reaction. */
export function SongHeartIcon({ saved, size }: { saved: boolean; size: number }) {
  return saved ? <IconHeartFilled size={size} /> : <IconHeart size={size} />;
}

/**
 * Adds a song to the viewer's Liked Songs or takes it out. Renders nothing for a viewer who may not
 * save songs: signed out, or without the `music` flag and not a moderator.
 */
export function SaveSongToggle({
  songId,
  children,
}: {
  songId: number;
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
    onSettled: async () => {
      const likedSongs = queryUtils.user.getBookmarkCollections
        .getData()
        ?.find((collection) => collection.type === CollectionType.Music);
      await Promise.all([
        queryUtils.collection.getUserCollectionItemsByItem.invalidate(),
        queryUtils.image.getInfinite.invalidate(
          likedSongs ? { collectionId: likedSongs.id } : undefined
        ),
      ]);
    },
  });

  if (!canSave) return null;
  return children({
    saved: !!savedIds?.includes(songId),
    toggle: () => {
      if (!isPending) mutate({ id: songId });
    },
    isLoading: isPending,
  });
}
