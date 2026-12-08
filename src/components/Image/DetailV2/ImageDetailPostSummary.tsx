import { useViewerBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { usePostImagesWithTail } from '~/components/Image/AsPosts/usePostImagesWithTail';
import { ImageDetailPostCard } from '~/components/Image/DetailV2/ImageDetailPostCard';
import { trpc } from '~/utils/trpc';

const NO_SEED: { id: number }[] = [];

/**
 * The post card for any image in a post: the post page's own reads (`post.get` for the title and
 * its visibility, the post's images through `usePostImagesWithTail`, at the viewer's own level, not
 * this image's rating), so a sibling shows only if the post page would show it to this viewer.
 * Contest posts get no strip: the post page caps their images at the collection's level on the
 * client, which this card does not repeat.
 */
export function ImageDetailPostSummary({ imageId, postId }: { imageId: number; postId: number }) {
  const browsingLevel = useViewerBrowsingLevelDebounced();
  const { data: post, isError } = trpc.post.get.useQuery({ id: postId });
  const isContest = !!post?.collectionId;
  const { images, fetched, hasMore, loadingPreferences } = usePostImagesWithTail({
    seed: NO_SEED,
    postId,
    browsingLevel,
    enabled: !!post && !isContest,
  });

  // Until the viewer's hidden preferences load, the filtered list (and the count) is not final.
  if (!post || isError || (!isContest && (!fetched || loadingPreferences))) return null;

  const siblings = isContest ? [] : images.filter((image) => image.id !== imageId);
  const total = siblings.length + 1;
  return (
    <ImageDetailPostCard
      post={post}
      postId={postId}
      siblings={siblings as Parameters<typeof ImageDetailPostCard>[0]['siblings']}
      totalLabel={isContest ? undefined : `${total}${hasMore ? '+' : ''} images`}
    />
  );
}
