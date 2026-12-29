import { useCallback, useMemo } from 'react';
import { getEffectiveGalleryHiddenUserIds } from '~/components/Image/AsPosts/gallery-hidden-users';
import { useGallerySettings } from '~/components/Image/AsPosts/gallery.utils';
import { useCurrentUser } from '~/hooks/useCurrentUser';

type GalleryItem = {
  id: number;
  postId?: number | null;
  user: { id: number };
  tagIds?: number[];
};

/** Whether the creator hid an item from the model's gallery, for lists read outside that gallery. */
export function useGalleryHiddenFilter({
  modelId,
  modelVersionId,
}: {
  modelId?: number;
  modelVersionId: number;
}) {
  const viewerId = useCurrentUser()?.id;
  const { gallerySettings, loading } = useGallerySettings({ modelId });

  const hidden = useMemo(
    () => ({
      images: new Set(gallerySettings?.hiddenImages?.[modelVersionId]),
      posts: new Set(gallerySettings?.hiddenPosts?.[modelVersionId]),
      tags: new Set(gallerySettings?.hiddenTags.map((tag) => tag.id)),
      users: new Set(
        getEffectiveGalleryHiddenUserIds({
          modelHiddenUserIds: gallerySettings?.hiddenUsers.map((user) => user.id),
          creatorHiddenUserIds: gallerySettings?.creatorHiddenUserIds,
          viewerId,
        })
      ),
    }),
    [gallerySettings, modelVersionId, viewerId]
  );

  const isHidden = useCallback(
    (item: GalleryItem) =>
      hidden.images.has(item.id) ||
      (!!item.postId && hidden.posts.has(item.postId)) ||
      hidden.users.has(item.user.id) ||
      !!item.tagIds?.some((id) => hidden.tags.has(id)),
    [hidden]
  );

  return {
    isHidden,
    galleryLevel: gallerySettings?.level,
    isReady: !!gallerySettings,
    isLoading: loading,
  };
}
