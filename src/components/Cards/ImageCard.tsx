import { imageStatsToReactionMetrics } from '~/components/Reaction/image-reaction-metrics';
import { IconInfoCircle } from '@tabler/icons-react';
import { ImageBuzzTip, Reactions } from '~/components/Reaction/Reactions';
import { useImagesContext } from '~/components/Image/Providers/ImagesProvider';
import { ImageContextMenu } from '~/components/Image/ContextMenu/ImageContextMenu';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { ImageMetaPopover2 } from '~/components/Image/Meta/ImageMetaPopover';
import { DurationBadge } from '~/components/DurationBadge/DurationBadge';
import { AspectRatioImageCard } from '~/components/CardTemplates/AspectRatioImageCard';
import type { AspectRatioImageCardProps } from '~/components/CardTemplates/AspectRatioImageCard';
import { CardRemixButton } from '~/components/Image/Remix/CardRemixButton';
import { MoreLikeThisButton } from '~/components/Image/MoreLikeThisButton';
import { REMIX_FRAME } from '~/components/RemixGallery/remix-card-state';
import { useRemixCardData } from '~/components/RemixGallery/use-remix-card-data';
import { RemixedCardFlyout } from '~/components/RemixGallery/RemixedCardFlyout';
import { CardStickerOverlay } from '~/components/Sticker/CardStickerOverlay';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { StickerPlacementCardBadge } from '~/components/Sticker/StickerPlacementCardBadge';
import { HatTurfBadge } from '~/components/HatTurf/HatTurfBadge';
import { HatButton } from '~/components/HatTurf/HatButton';
import { HatTurfCardProvider } from '~/components/HatTurf/HatTurfCardProvider';
import { HatTurfLayer } from '~/components/HatTurf/HatTurfLayer';
import { useReactionNudgeClass } from '~/components/HatTurf/reaction-nudge';
import { UserAvatarSimple } from '~/components/UserAvatar/UserAvatarSimple';
import cardClasses from '~/components/Cards/Cards.module.css';
import { ThemeIcon } from '@mantine/core';
import clsx from 'clsx';

export function ImageCard(props: Props) {
  return (
    <HatTurfCardProvider>
      <ImageCardContent {...props} />
    </HatTurfCardProvider>
  );
}

function ImageCardContent({
  data,
  hideCreator,
  aspectRatio,
  mediaWidth,
  playInPlace,
  priority,
}: Props) {
  const { getImages, ...context } = useImagesContext();
  const features = useFeatureFlags();
  // Called unconditionally: inside the `??` below it would sit after a
  // short-circuit, which is a conditional hook call.
  const remix = useRemixCardData(data.id);

  return (
    <AspectRatioImageCard
      image={data}
      aspectRatio={aspectRatio}
      mediaWidth={mediaWidth}
      playInPlace={playInPlace}
      priority={priority}
      // The owner's own cosmetic wins; the remix frame is only a fallback.
      cosmetic={data.cosmetic?.data ?? (remix.any ? REMIX_FRAME : undefined)}
      eventDecoration={data.eventDecoration?.data}
      eventDecorationOn={{ entityType: 'Image', entityId: data.id }}
      routedDialog={{
        name: 'imageDetail',
        state: { imageId: data.id, images: getImages(), ...context },
      }}
      overlay={({ safe }) =>
        safe && (
          <>
            {/* Not mounted with the flag off: a card is rendered by the hundred. */}
            {features.stickerPlacement && <CardStickerOverlay imageId={data.id} />}
            <HatTurfLayer imageId={data.id} />
          </>
        )
      }
      header={
        <div className="flex w-full items-start justify-between">
          <div className="flex flex-nowrap items-center gap-1">
            <HatTurfBadge imageId={data.id} />
            {data.type === 'video' && data.metadata && 'duration' in data.metadata && (
              <DurationBadge duration={data.metadata.duration ?? 0} className={cardClasses.chip} />
            )}
          </div>
          <div className="ml-auto flex flex-col gap-2">
            <ImageContextMenu image={data} />
            <CardRemixButton image={data} />
            <MoreLikeThisButton image={data} withPreview />
          </div>
        </div>
      }
      footer={({ safe }) => (
        <div className={clsx(cardClasses.footer, 'flex w-full flex-col gap-2')}>
          {/* In the footer, not over the media: this card's footer is painted on
              the image at the same bottom edge, so an anchored panel lands on the
              reaction counts. */}
          {safe && <RemixedCardFlyout imageId={data.id} />}
          {!hideCreator && (
            <UserAvatarSimple
              {...data.user}
              classNames={{
                avatar: cardClasses.creatorAvatar,
                namePill: cardClasses.creatorPill,
                namePillPlate: cardClasses.creatorPillPlate,
                badge: cardClasses.creatorBadge,
              }}
            />
          )}
          <ImageCardActionRow data={data} />
        </div>
      )}
    />
  );
}

function ImageCardActionRow({ data }: { data: ImagesInfiniteModel }) {
  const features = useFeatureFlags();
  const nudge = useReactionNudgeClass({
    imageId: data.id,
    ownerId: data.user.id,
    reactions: data.reactions,
  });
  const hasMetaButton = features.imageCardInfoButton && data.hasMeta;

  return (
    <div className={cardClasses.actions}>
      <div className={cardClasses.actionRow}>
        <Reactions
          className={clsx(cardClasses.reactions, nudge)}
          entityId={data.id}
          entityType="image"
          reactions={data.reactions}
          metricsUnknown={data.stats?.statsUnknown}
          metrics={imageStatsToReactionMetrics(data.stats)}
          targetUserId={data.user.id}
          abbreviate
          disableBuzzTip
        />
      </div>
      <div className={cardClasses.tipRow}>
        {!data.poi && (
          <ImageBuzzTip
            entityId={data.id}
            targetUserId={data.user.id}
            tippedAmountCount={data.stats?.tippedAmountCountAllTime}
            metricsUnknown={data.stats?.statsUnknown}
            className={clsx(cardClasses.reactions, 'flex items-center pl-0.5')}
          />
        )}
        <div className={cardClasses.tipEnd}>
          {features.stickerPlacement && <StickerPlacementCardBadge imageId={data.id} />}
          <HatButton imageId={data.id} />
          {hasMetaButton && (
            <ImageMetaPopover2 imageId={data.id} type={data.type}>
              <ThemeIcon className={cardClasses.infoChip} variant="light">
                <IconInfoCircle color="white" strokeWidth={2.5} size={18} />
              </ThemeIcon>
            </ImageMetaPopover2>
          )}
        </div>
      </div>
    </div>
  );
}

type Props = {
  data: ImagesInfiniteModel;
  /** For a gallery of one creator's images (their own profile), where the name repeats on every card. */
  hideCreator?: boolean;
  aspectRatio?: AspectRatioImageCardProps<'imageDetail'>['aspectRatio'];
  mediaWidth?: number;
  /** A video plays inside the card instead of opening the viewer: an article embed. */
  playInPlace?: boolean;
  /** On screen at first paint; see `AspectRatioImageCard`. */
  priority?: boolean;
};
