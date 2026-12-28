import { useViewerBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { usePostImagesWithTail } from '~/components/Image/AsPosts/usePostImagesWithTail';
import { useFeedAddonFilters } from '~/components/Image/image.utils';
import { SearchBrowsingScope } from '~/components/Search/SearchBrowsingScope';
import { ImageDetailPostCard } from '~/components/Image/DetailV2/ImageDetailPostCard';
import { trpc } from '~/utils/trpc';

const NO_SEED: { id: number }[] = [];

/**
 * The post card for any image in a post: the post page's own reads (`post.get` for the title and
 * its visibility, the post's images through `usePostImagesWithTail`, at the viewer's own level, not
 * this image's rating), so a sibling shows only if the post page would show it to this viewer.
 * Contest posts get no strip: the post page caps their images at the collection's level on the
 * client, which this card does not repeat.
 *
 * Scoped like search: the sidebar's level and addons follow this image's rating, and siblings are
 * other images, so both follow the viewer here.
 */
export function ImageDetailPostSummary(props: { imageId: number; postId: number }) {
  return (
    <SearchBrowsingScope>
      <PostSummary {...props} />
    </SearchBrowsingScope>
  );
}

function PostSummary({ imageId, postId }: { imageId: number; postId: number }) {
  const browsingLevel = useViewerBrowsingLevelDebounced();
  // The post page sends the viewer's browsing-settings addons (minor, POI, excluded tags) with the
  // read, so the server drops those images too.
  const filters = useFeedAddonFilters({});
  const { data: post, isError } = trpc.post.get.useQuery({ id: postId });
  const isContest = !!post?.collectionId;
  const { images, fetched, hasMore, loadingPreferences } = usePostImagesWithTail({
    seed: NO_SEED,
    postId,
    filters,
    browsingLevel,
    // Not gated on post.get, so both reads run at once; a contest post's answer goes unused.
    enabled: true,
  });

  // Until the viewer's hidden preferences load, the filtered list (and the count) is not final.
  if (!post || isError || (!isContest && (!fetched || loadingPreferences))) return null;

  const siblings = isContest ? [] : images.filter((image) => image.id !== imageId);
  const total = siblings.length + 1;
  // "items": a post holds songs and videos as well as images.
  const plural = total === 1 && !hasMore ? 'item' : 'items';
  return (
    <ImageDetailPostCard
      post={post}
      postId={postId}
      siblings={siblings as Parameters<typeof ImageDetailPostCard>[0]['siblings']}
      totalLabel={isContest ? undefined : `${total}${hasMore ? '+' : ''} ${plural}`}
    />
  );
}
