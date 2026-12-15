import { Text } from '@mantine/core';
import clsx from 'clsx';
import React, { type Key } from 'react';
import type { ImpressionTarget } from '~/components/TrackView/useTrackImpression';
import type { DialogKey, DialogState } from '~/components/Dialog/routed-dialog/registry';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import { EdgeMedia2 } from '~/components/EdgeMedia/EdgeMedia';
import { getSkipValue } from '~/components/EdgeMedia/EdgeMedia.util';
import { OnsiteIndicator } from '~/components/Image/Indicators/OnsiteIndicator';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { ConnectType } from '~/components/ImageGuard/ImageGuard2';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import { NextLink } from '~/components/NextLink/NextLink';
import { OpenInViewerLink } from '~/components/CardTemplates/OpenInViewerLink';
import { guardLabelFor, SongCardArt } from '~/components/Cards/SongCardArt';
import type { VideoMetadata } from '~/server/schema/media.schema';
import type { ContentDecorationCosmetic } from '~/server/selectors/cosmetic.selector';
import type { MediaType } from '~/shared/utils/prisma/enums';
import { AspectRatioCard } from './AspectRatioCard';
import cardStyles from './AspectRatioCard.module.scss';
import styles from './AspectRatioImageCard.module.scss';
import type { EventDecorationEntity } from '~/components/Cosmetics/EventDecoration/WornHatPopover';
import type { EventDecorationData } from '~/shared/constants/event-decoration.constants';

type ContentTypeProps =
  | {
      contentType?: never;
      contentId?: never;
    }
  | {
      contentType: ConnectType;
      contentId: Key;
    };

type ImageProps = {
  id: number;
  url: string;
  type: MediaType;
  name?: string | null;
  metadata: MixedObject | null;
  nsfwLevel?: number;
  userId?: number;
  user?: { id: number };
  width?: number | null;
  height?: number | null;
  hash?: string | null;
  thumbnailUrl?: string | null;
};

type RoutedDialogProps<T extends DialogKey> = { name: T; state: DialogState<T> };

export type AspectRatioImageCardProps<T extends DialogKey> = {
  href?: string;
  /** Named ratio, or a raw width/height number to follow the media's own shape. */
  aspectRatio?: 'portrait' | 'landscape' | 'square' | number;
  /** The width the media is requested at, for a card much wider than a feed card. */
  mediaWidth?: number;
  onClick?: React.MouseEventHandler;
  cosmetic?: ContentDecorationCosmetic['data'];
  /** Worn beside the frame; see TwCosmeticWrapper. */
  eventDecoration?: EventDecorationData | null;
  /** The content wearing the event decoration, so a click on it can open its stats. */
  eventDecorationOn?: EventDecorationEntity;
  className?: string;
  image?: ImageProps;
  header?: React.ReactNode | ((props: { safe?: boolean }) => React.ReactNode);
  footer?: React.ReactNode | ((props: { safe?: boolean }) => React.ReactNode);
  /**
   * Drawn over the media, under the header and footer. Unlike those it gets the
   * whole content box rather than a padded strip, because what goes here is
   * positioned against the artwork.
   */
  overlay?: React.ReactNode | ((props: { safe?: boolean }) => React.ReactNode);
  footerGradient?: boolean;
  onSite?: boolean;
  routedDialog?: RoutedDialogProps<T>;
  target?: string;
  isRemix?: boolean;
  explain?: boolean;
  /**
   * Force the corner browsing-level badge to render on every card, not just
   * mod/owner views of safe content. Mirrors `ImageGuard2.BlurToggle`'s
   * `alwaysVisible`. With this on, the corner slot is a static level
   * indicator; the click-to-reveal toggle on blurred content stays on the
   * centered "This image is rated X" overlay rendered by ImageGuard2.
   */
  alwaysVisibleBadge?: boolean;
  /** Accessible fallback alt text when the image itself has no name (e.g. the card's title). */
  alt?: string;
  /**
   * The entity this card IS, for impression tracking. The image it renders is
   * added automatically — a model card presents both a model and whichever cover
   * image the viewer's browsing level selected, and the image's creator is
   * entitled to that impression even though the card is not about the image.
   */
  impression?: ImpressionTarget;
  /** Safe videos play in place on click, with sound; a corner link opens `routedDialog` when given. */
  playInPlace?: boolean;
  /**
   * On screen at first paint (the first row of a feed that opts in). The media mounts and shows
   * without waiting for the visibility observer, and loads ahead of the rest. See `EdgeMedia`'s
   * `priority`.
   */
  priority?: boolean;
} & ContentTypeProps;

const IMAGE_CARD_WIDTH = 450;

export function AspectRatioImageCard<T extends DialogKey>({
  href,
  aspectRatio = 'portrait',
  onClick,
  cosmetic,
  eventDecoration,
  eventDecorationOn,
  className,
  contentType,
  contentId,
  image,
  header,
  footer,
  overlay,
  footerGradient,
  onSite,
  routedDialog,
  target,
  isRemix,
  explain,
  alwaysVisibleBadge,
  alt,
  impression,
  mediaWidth = IMAGE_CARD_WIDTH,
  playInPlace,
  priority,
}: AspectRatioImageCardProps<T>) {
  const features = useFeatureFlags();
  const playsInPlace = !!playInPlace && image?.type === 'video';
  const originalAspectRatio = image && image.width && image.height ? image.width / image.height : 1;

  // Rebuilt every render, deliberately not memoized: useTrackImpression keys its
  // effect on the entity IDENTITIES rather than on the array's identity, so a new
  // array per render costs nothing and a memo would only add a stale-deps hazard.
  const impressions: ImpressionTarget[] | undefined =
    impression || image
      ? [
          ...(impression ? [impression] : []),
          // An image card passes its own image as `impression` too; the buffer
          // dedupes on entity identity, so the duplicate costs nothing and no
          // caller has to know whether the shell already covered it.
          ...(image ? [{ entityType: 'Image' as const, entityId: image.id }] : []),
        ]
      : undefined;

  return (
    <AspectRatioCard
      aspectRatio={aspectRatio}
      cosmetic={cosmetic}
      eventDecoration={eventDecoration}
      eventDecorationOn={eventDecorationOn}
      className={className}
      impressions={impressions}
      priority={priority}
      render={({ inView }) => {
        // A card mounts no media until the visibility observer reports it in view, a frame and
        // a re-render after the card itself mounts. A priority card skips that wait: its media
        // mounts with the card, so its image starts loading in that commit, and AspectRatioCard
        // shows it without the fade, so it paints as soon as it has loaded.
        if (!inView && !priority) return null;

        if (!image) {
          return (
            <>
              <LinkOrClick
                href={href}
                onClick={onClick}
                routedDialog={routedDialog}
                className={styles.linkOrClick}
                // No-image branch already contains visible "No Image" text; only
                // override the name when the caller supplied a semantic title.
                aria-label={alt || undefined}
              >
                <div className="flex h-full items-center justify-center">
                  <Text c="dimmed">No Image</Text>
                </div>
              </LinkOrClick>
              {header && (
                <div className={cardStyles.header}>
                  {typeof header === 'function' ? header({}) : header}
                </div>
              )}
              {footer && (
                <div
                  className={clsx(cardStyles.footer, {
                    [cardStyles.gradient]: footerGradient,
                  })}
                >
                  {typeof footer === 'function' ? footer({}) : footer}
                </div>
              )}
              {onSite && <OnsiteIndicator isRemix={isRemix} />}
            </>
          );
        }

        return (
          <ImageGuard2
            connectId={contentId as any}
            connectType={contentType as any}
            image={image}
            explain={explain}
            explainLabel={guardLabelFor(image.type)}
          >
            {(safe) => {
              // Never for blurred media: that keeps its link, as on every other card.
              const inPlace = safe && playsInPlace;
              const media =
                image.type === 'audio' ? (
                  <SongCardArt
                    songId={image.id}
                    showCover={safe}
                    // SongArt requests twice its width.
                    width={mediaWidth / 2}
                    iconSize={48}
                    className="size-full"
                    gradient
                  />
                ) : !safe ? (
                  image.hash ? (
                    <MediaHash {...image} />
                  ) : (
                    <EdgeMedia2
                      metadata={image.metadata as MixedObject}
                      src={image.url}
                      name={image.name ?? image.id.toString()}
                      alt={image.name ?? alt ?? undefined}
                      type={image.type}
                      imageId={image.id}
                      thumbnailUrl={image.thumbnailUrl}
                      placeholder="empty"
                      className={clsx(styles.image, styles.blurred, {
                        [styles.top]: originalAspectRatio < 1,
                      })}
                      wrapperProps={{ className: 'flex-1 h-full' }}
                      width={mediaWidth}
                      hiDpi={features.hiDpiPreviews}
                      sourceWidth={image.width}
                      contain
                      priority={priority}
                    />
                  )
                ) : (
                  <EdgeMedia2
                    metadata={image.metadata as MixedObject}
                    src={image.url}
                    name={image.name ?? image.id.toString()}
                    alt={image.name ?? alt ?? undefined}
                    type={image.type}
                    imageId={image.id}
                    thumbnailUrl={image.thumbnailUrl}
                    placeholder="empty"
                    className={clsx(styles.image, {
                      [styles.top]: originalAspectRatio < 1,
                    })}
                    wrapperProps={{ className: 'flex-1 h-full' }}
                    width={originalAspectRatio > 1 ? mediaWidth * originalAspectRatio : mediaWidth}
                    hiDpi={features.hiDpiPreviews}
                    sourceWidth={image.width}
                    skip={
                      image.type === 'video'
                        ? getSkipValue({
                            type: image.type,
                            metadata: image.metadata as VideoMetadata,
                          })
                        : undefined
                    }
                    contain
                    priority={priority}
                    videoProps={inPlace ? { tapToPlay: true, keepPlaying: true } : undefined}
                  />
                );

              return (
                <>
                  {inPlace ? (
                    <div className={styles.linkOrClick}>{media}</div>
                  ) : (
                    <LinkOrClick
                      href={href}
                      onClick={onClick}
                      routedDialog={routedDialog}
                      className={styles.linkOrClick}
                      target={target}
                      // Prefer the caller-supplied `alt` (a semantic title, e.g. the
                      // model name) over the raw image name (often an upload filename).
                      // `||` (not `??`) so an empty-string name can't yield an empty label.
                      aria-label={alt || image.name || 'View media'}
                    >
                      {media}
                    </LinkOrClick>
                  )}
                  {overlay && (typeof overlay === 'function' ? overlay({ safe }) : overlay)}
                  <div className={cardStyles.header}>
                    <ImageGuard2.BlurToggle
                      className={cardStyles.chip}
                      alwaysVisible={alwaysVisibleBadge}
                    />
                    {inPlace && routedDialog && <OpenInViewerLink routedDialog={routedDialog} />}
                    {typeof header === 'function' ? header({ safe }) : header}
                  </div>
                  {footer && (
                    <div
                      className={clsx(cardStyles.footer, {
                        [cardStyles.gradient]: footerGradient,
                      })}
                    >
                      {typeof footer === 'function' ? footer({ safe }) : footer}
                    </div>
                  )}
                  {onSite && <OnsiteIndicator isRemix={isRemix} />}
                </>
              );
            }}
          </ImageGuard2>
        );
      }}
    />
  );
}

export function LinkOrClick<T extends DialogKey>({
  href,
  onClick,
  children,
  routedDialog,
  className,
  target,
  'aria-label': ariaLabel,
}: {
  href?: string;
  onClick?: React.MouseEventHandler;
  children: React.ReactElement;
  routedDialog?: RoutedDialogProps<T>;
  className?: string;
  target?: string;
  'aria-label'?: string;
}) {
  return href ? (
    <NextLink href={href} className={className} target={target} aria-label={ariaLabel}>
      {children}
    </NextLink>
  ) : routedDialog ? (
    <RoutedDialogLink {...routedDialog} className={className} aria-label={ariaLabel}>
      {children}
    </RoutedDialogLink>
  ) : onClick ? (
    <button onClick={onClick} className={className} aria-label={ariaLabel}>
      {children}
    </button>
  ) : (
    children
  );
}
