import {
  PostOPBadge,
  PostResourceIndicators,
  PostReviewBadge,
  PostUnpublishedMarker,
} from '~/components/Image/AsPosts/GalleryPostMarkers';
import { ImageContextMenuProvider } from '~/components/Image/ContextMenu/ImageContextMenuProvider';
import { GalleryModerationMenuItems } from '~/components/Image/ContextMenu/ImagesAsPostsContextMenu';
import { SongCard, SongCardCover, SongCardDetails } from '~/components/Music/SongCard';
import { SponsoredBadge } from '~/components/Promotion/SponsoredBadge';
import type { ImagesAsPostModel } from '~/server/controllers/image.controller';

const galleryMenuItems: React.ComponentProps<
  typeof ImageContextMenuProvider
>['additionalMenuItemsAfter'] = (image) => <GalleryModerationMenuItems image={image} />;

const singleGuard = {};

/** A gallery post that is one song: the Song Card, carrying what the post header would say. */
export function GallerySongCard({
  data,
  height,
  borderColor,
}: {
  data: ImagesAsPostModel;
  height: number;
  borderColor?: string;
}) {
  const [image] = data.images;
  return (
    <ImageContextMenuProvider additionalMenuItemsAfter={galleryMenuItems}>
      <SongCard
        data={image}
        height={height}
        borderColor={borderColor}
        guard={singleGuard}
        detailState={{ imageId: image.id, images: [image] }}
        coverBadges={data.sponsored && <SponsoredBadge kind="post" />}
        bylineEnd={
          <>
            <PostOPBadge data={data} />
            <PostResourceIndicators data={data} />
            <PostUnpublishedMarker data={data} size={22} />
            <PostReviewBadge data={data} compact />
          </>
        }
      />
    </ImageContextMenuProvider>
  );
}

/** A song in a post's carousel; the post header above it already names the creator. */
export function GallerySongSlide({
  image,
  postId,
  getDetailState,
  style,
}: {
  image: ImagesAsPostModel['images'][number];
  postId: number;
  getDetailState: React.ComponentProps<typeof SongCardCover>['getDetailState'];
  style?: React.CSSProperties;
}) {
  return (
    <ImageContextMenuProvider additionalMenuItemsAfter={galleryMenuItems}>
      <div className="flex size-full flex-col bg-gray-0 dark:bg-dark-6" style={style}>
        <SongCardCover
          data={image}
          guard={{ connectType: 'post', connectId: postId }}
          getDetailState={getDetailState}
        />
        <SongCardDetails data={image} getDetailState={getDetailState} />
      </div>
    </ImageContextMenuProvider>
  );
}
