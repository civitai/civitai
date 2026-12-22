import { imageStatsToReactionMetrics } from '~/components/Reaction/image-reaction-metrics';
import { useShowEventCosmetics } from '~/providers/BrowserSettingsProvider';
import { Badge, Button, Center, Group, Loader, Paper } from '@mantine/core';
import { IconBrush, IconInfoCircle } from '@tabler/icons-react';
import { Fragment, useMemo, useRef, useState } from 'react';
import { AdPostBanner } from '~/components/Ads/AdPlacements';
import HoverActionButton from '~/components/Cards/components/HoverActionButton';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { shouldDisplayHtmlControls } from '~/components/EdgeMedia/EdgeMedia.util';
import type { EdgeVideoRef } from '~/components/EdgeMedia/EdgeVideo';
import { ImageContextMenu } from '~/components/Image/ContextMenu/ImageContextMenu';
import { SongContextMenu } from '~/components/Music/SongContextMenu';
import { ImageMetaPopover2 } from '~/components/Image/Meta/ImageMetaPopover';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import { PostContestCollectionInfoAlert } from '~/components/Post/Detail/PostContestCollectionInfoAlert';
import { PostStickerOverlay } from '~/components/Post/Detail/PostStickerOverlay';
import { postSongList, PostSongTile, SongMenuItems } from '~/components/MusicPlayer/PostSong';
import { StickerPlacementBatchProvider } from '~/components/Sticker/StickerPlacementBatchProvider';
import { StickerPlacementCardBadge } from '~/components/Sticker/StickerPlacementCardBadge';
import { ImpressionSentinel } from '~/components/TrackView/ImpressionSentinel';
import { Reactions } from '~/components/Reaction/Reactions';
import { useCurrentUserSettings } from '~/components/UserSettings/hooks';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { MAX_POST_IMAGES_WIDTH } from '~/server/common/constants';
import type { VideoMetadata } from '~/server/schema/media.schema';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { CollectionItemStatus, MediaType } from '~/shared/utils/prisma/enums';
import { RemixMenu, isRemixMenuVisible } from '~/components/Image/Remix/RemixMenu';
import type { PostContestCollectionItem } from '~/types/router';
import clsx from 'clsx';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import {
  ImageMediaHat,
  imageMediaHatClearLeft,
} from '~/components/Cosmetics/EventDecoration/EventDecorationOverlay';
import { HatLayerHost } from '~/components/Cosmetics/EventDecoration/HatLayer';
import type { DetailText } from '~/components/Image/Detail/detail-items';
import { mergeDetailItems } from '~/components/Image/Detail/detail-items';
import { PostTextBlock } from '~/components/Post/Detail/PostTextBlock';

const maxWidth = MAX_POST_IMAGES_WIDTH;
const maxInitialImages = 20;

// Width at which the media's height equals the space below the header, so the whole image fits on screen.
const fitToScreenWidth = (width: number, height: number) =>
  `calc((100dvh - var(--header-height) - 16px) * ${width} / ${height})`;
export function PostImages({
  postId,
  postTitle,
  images,
  isLoading,
  collectionItems,
  isOwner,
  isModerator,
  texts,
  authorId,
  linkedTextId,
}: {
  postId: number;
  /** Names the post's songs in Up next. */
  postTitle?: string | null;
  images: ImagesInfiniteModel[];
  /** The post's storyline text items (`post.get`), read inline between the images. */
  texts?: DetailText[];
  /** The post's author: their own unrated text is not blurred for them. */
  authorId?: number;
  /** The text a `?text=` link names: shown even past the fold, and scrolled to. */
  linkedTextId?: number;
  isLoading?: boolean;
  collectionItems?: PostContestCollectionItem[];
  isOwner?: boolean;
  isModerator?: boolean;
}) {
  const [showMore, setShowMore] = useState(false);
  const videoRef = useRef<EdgeVideoRef | null>(null);
  const features = useFeatureFlags();
  const showEventCosmetics = useShowEventCosmetics();
  const { fitPostImagesToScreen } = useCurrentUserSettings();

  // Every image in the post, not the `_images` slice below: the batch provider
  // keys its chunks on the joined id string, so handing it a slice that grows on
  // "Load more" refetches the first twenty alongside the rest. A post is well
  // inside the provider's 100-id chunk, so this is one query either way.
  const imageIds = useMemo(() => images.map((image) => image.id), [images]);
  // With the music flag a song plays in the global player, the post's songs as the list.
  const songs = useMemo(
    () => (features.music ? images.filter((image) => image.type === MediaType.audio) : []),
    [features.music, images]
  );
  const songIds = useMemo(() => songs.map((song) => song.id), [songs]);
  const songList = postSongList(postTitle, songs);
  const items = useMemo(() => mergeDetailItems(images, texts), [images, texts]);

  if (isLoading)
    return (
      <Paper component={Center} p="xl" mih={300} withBorder>
        <Group>
          <Loader />
          Loading Images
        </Group>
      </Paper>
    );

  const remainingItems = items.length - maxInitialImages;
  const linkedPastFold =
    !!linkedTextId &&
    items.findIndex((item) => item.type === 'text' && item.text.id === linkedTextId) >=
      maxInitialImages;
  const _items = showMore || linkedPastFold ? items : items.slice(0, maxInitialImages);
  // The post's first image heads the page and is usually its largest paint, so it alone loads at
  // once and at high priority (see EdgeMedia's `priority`); a text block above it does not move it.
  const firstImageId = items.find((item) => item.type === 'image')?.image.id;

  return (
    <StickerPlacementBatchProvider imageIds={imageIds}>
      <ContainerProvider containerName="post-detail" className="gap-4">
        {_items.map((item, i) => {
          if (item.type === 'text')
            return (
              <PostTextBlock
                key={item.key}
                text={item.text}
                postId={postId}
                userId={authorId}
                linked={item.text.id === linkedTextId}
              />
            );
          const image = item.image;
          const width = image.width ?? maxWidth;
          const imageCollectionItem = collectionItems?.find((item) => item.imageId === image.id);
          const showImageCollectionBadge =
            imageCollectionItem?.tag &&
            (isOwner ||
              isModerator ||
              imageCollectionItem.status === CollectionItemStatus.ACCEPTED);
          const vimeoVideoId = (image.metadata as VideoMetadata)?.vimeoVideoId;
          const isSong = features.music && image.type === MediaType.audio;
          const showsControlStrip =
            image.type === MediaType.video &&
            (features.nativeVideoControls || shouldDisplayHtmlControls(image));

          return (
            <Fragment key={image.id}>
              <PostContestCollectionInfoAlert
                isOwner={isOwner}
                collectionItem={imageCollectionItem}
                itemLabel="image"
                isModerator={isModerator}
              />
              <Paper
                key={image.id}
                radius="md"
                className="relative [--event-decoration-allowance:12px] md:[--event-decoration-allowance:36px]"
                shadow="md"
                mx="auto"
                style={{
                  maxWidth: '100%',
                  width:
                    fitPostImagesToScreen && image.width && image.height
                      ? `min(${Math.min(width, maxWidth)}px, ${fitToScreenWidth(
                          image.width,
                          image.height
                        )})`
                      : width < maxWidth
                      ? width
                      : maxWidth,
                }}
              >
                {/* Host sits outside the clip so hats can overhang the rounded corner. */}
                <HatLayerHost>
                  <div className="overflow-hidden" style={{ borderRadius: 'inherit' }}>
                    <ImageGuard2 image={image} connectType="post" connectId={postId}>
                      {(safe) => (
                        <>
                          <div
                            className="relative"
                            style={{
                              aspectRatio:
                                image.width && image.height
                                  ? `${image.width}/${image.height}`
                                  : undefined,
                            }}
                          >
                            <ImpressionSentinel
                              impressions={[{ entityType: 'Image', entityId: image.id }]}
                            />
                            <ImageMediaHat imageId={image.id} decoration={image.eventDecoration} />
                            <Group
                              gap={4}
                              className={clsx(
                                'absolute z-10',
                                // A song's rating sits on its cover, which the tile insets by 12px, 16px from `sm`.
                                isSong
                                  ? 'left-4 top-4 sm:left-6 sm:top-6'
                                  : 'left-[max(0.5rem,var(--event-decoration-clear-left,0px))] top-2'
                              )}
                              style={imageMediaHatClearLeft(
                                showEventCosmetics ? image.eventDecoration : null,
                                true
                              )}
                            >
                              <ImageGuard2.BlurToggle />
                              {features.stickerPlacement && (
                                <StickerPlacementCardBadge imageId={image.id} />
                              )}
                              {showImageCollectionBadge && (
                                <Badge variant="filled" color="gray">
                                  {imageCollectionItem?.tag?.name}
                                </Badge>
                              )}
                            </Group>
                            <div
                              className={clsx('absolute right-2 top-2 z-10 flex flex-col gap-2', {
                                'right-10 top-2.5': !!vimeoVideoId,
                              })}
                            >
                              {isSong ? (
                                <SongContextMenu
                                  image={image}
                                  // On the card's own background, not over media: the theme's
                                  // dimmed text, without the over-image white and shadow.
                                  className="[&_svg]:stroke-gray-7 [&_svg]:[filter:none] dark:[&_svg]:stroke-dark-1"
                                  leadingMenuItems={<SongMenuItems song={image} list={songList} />}
                                />
                              ) : (
                                <ImageContextMenu image={image} />
                              )}
                              {features.imageGeneration && isRemixMenuVisible(image) && (
                                <RemixMenu image={image} source="remix:post-image-card">
                                  <HoverActionButton
                                    label="Remix"
                                    size={30}
                                    color="white"
                                    variant="filled"
                                    data-activity="remix:post-image-card"
                                    onClick={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                    }}
                                  >
                                    <IconBrush stroke={2.5} size={16} />
                                  </HoverActionButton>
                                </RemixMenu>
                              )}
                            </div>
                            {isSong ? (
                              safe ? (
                                <PostSongTile song={image} list={songList} songIds={songIds} />
                              ) : (
                                <div className="h-32">
                                  <MediaHash {...image} />
                                </div>
                              )
                            ) : (
                              <RoutedDialogLink
                                name="imageDetail"
                                state={{
                                  imageId: image.id,
                                  images,
                                  texts,
                                  collectionId: imageCollectionItem?.collection?.id,
                                }}
                                // A link drags by default, so a press-and-move on the video controls
                                // becomes a link drag that eats the click. Media opts into its own drag.
                                draggable={!showsControlStrip}
                                onClick={() => {
                                  if (videoRef.current) videoRef.current.stop();
                                }}
                              >
                                {!safe ? (
                                  <div
                                    style={{
                                      position: 'absolute',
                                      top: 0,
                                      bottom: 0,
                                      aspectRatio: (image.width ?? 1) / (image.height ?? 1),
                                    }}
                                  >
                                    <MediaHash {...image} />
                                  </div>
                                ) : (
                                  <EdgeMedia
                                    src={image.url}
                                    name={image.name}
                                    alt={image.name ?? undefined}
                                    type={image.type}
                                    imageId={image.id}
                                    priority={image.id === firstImageId}
                                    width={width < maxWidth ? width : maxWidth}
                                    hiDpi={features.hiDpiPreviews}
                                    sourceWidth={image.width}
                                    original={image.type === 'video'}
                                    anim={safe}
                                    html5Controls={showsControlStrip}
                                    // Fullscreen belongs to the image detail view, which this media
                                    // links to. Chromium-only; other browsers still show the button,
                                    // which EdgeVideo's fullscreen guards keep usable.
                                    videoProps={{ controlsList: 'nofullscreen' }}
                                    videoRef={videoRef}
                                    vimeoVideoId={vimeoVideoId}
                                  />
                                )}
                                {safe && showsControlStrip && (
                                  // Firefox's native controls take every click on the video and
                                  // dispatch nothing to the page, so the link never opens. This
                                  // layer catches clicks above the control strip, in Firefox only:
                                  // in Chromium it would cover the controls' overflow menu.
                                  <div
                                    data-testid="post-video-link-layer"
                                    className="absolute inset-x-0 bottom-12 top-0 hidden supports-[-moz-appearance:none]:block"
                                  />
                                )}
                              </RoutedDialogLink>
                            )}
                            {safe && features.stickerPlacement && (
                              <PostStickerOverlay imageId={image.id} />
                            )}
                          </div>
                          <div
                            className={clsx(
                              'flex items-start justify-between gap-2 p-2 empty:hidden',
                              isSong && 'border-t border-gray-3 dark:border-dark-4'
                            )}
                          >
                            {/* Wraps: a tall image fitted to the screen makes a narrow card, and the
                                card clips, so the Buzz tip at the end of the row would be cut off. */}
                            <Reactions
                              className="flex-wrap !justify-start"
                              entityId={image.id}
                              entityType="image"
                              reactions={image.reactions}
                              metricsUnknown={image.stats?.statsUnknown}
                              metrics={imageStatsToReactionMetrics(image.stats)}
                              targetUserId={image.user.id}
                              readonly={!safe}
                              disableBuzzTip={image.poi}
                            />
                            {image.hasMeta && (
                              <div className="ml-auto">
                                <ImageMetaPopover2 imageId={image.id} type={image.type}>
                                  <LegacyActionIcon size="md" component="span">
                                    <IconInfoCircle strokeWidth={2.5} size={20} />
                                  </LegacyActionIcon>
                                </ImageMetaPopover2>
                              </div>
                            )}
                          </div>
                        </>
                      )}
                    </ImageGuard2>
                  </div>
                </HatLayerHost>
              </Paper>
              {i > 0 && (i - 1) % 3 === 0 && <AdPostBanner maxWidth={760} preserveLayout={false} />}
            </Fragment>
          );
        })}
        {remainingItems > 0 && (
          <Button onClick={() => setShowMore(true)}>
            Load {remainingItems} more {texts?.length ? 'items' : 'images'}
          </Button>
        )}
      </ContainerProvider>
    </StickerPlacementBatchProvider>
  );
}
