import { ImageContextMenuProvider } from '~/components/Image/ContextMenu/ImageContextMenuProvider';
import { GalleryModerationMenuItems } from '~/components/Image/ContextMenu/ImagesAsPostsContextMenu';
import { SongCardCover, SongCardDetails } from '~/components/Music/SongCard';
import type { ImagesAsPostModel } from '~/server/controllers/image.controller';

const galleryMenuItems: React.ComponentProps<
  typeof ImageContextMenuProvider
>['additionalMenuItemsAfter'] = (image) => <GalleryModerationMenuItems image={image} />;

/** A song in a gallery post, under the post header, which already names the creator. */
export function GallerySongSlide({
  image,
  postId,
  getDetailState,
  style,
}: {
  image: ImagesAsPostModel['images'][number];
  /** Set in a carousel, where one Show uncovers the whole post. */
  postId?: number;
  getDetailState: React.ComponentProps<typeof SongCardCover>['getDetailState'];
  style?: React.CSSProperties;
}) {
  return (
    <ImageContextMenuProvider additionalMenuItemsAfter={galleryMenuItems}>
      <div className="flex size-full flex-col bg-gray-0 dark:bg-dark-6" style={style}>
        <SongCardCover
          data={image}
          guard={postId ? { connectType: 'post', connectId: postId } : {}}
          getDetailState={getDetailState}
        />
        <SongCardDetails data={image} getDetailState={getDetailState} />
      </div>
    </ImageContextMenuProvider>
  );
}
