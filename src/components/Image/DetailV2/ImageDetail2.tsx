import { imageStatsToReactionMetrics } from '~/components/Reaction/image-reaction-metrics';
import { useImageStatsFillIn } from '~/components/Image/hooks/useImageStatsFillIn';
import { storedSongDurationSec } from '~/shared/utils/song-play';
import type { ActionIconProps, BadgeProps, ButtonProps } from '@mantine/core';
import {
  Anchor,
  Badge,
  Button,
  CloseButton,
  Group,
  RingProgress,
  ScrollArea,
  Text,
  useMantineTheme,
  rgba,
} from '@mantine/core';
import { Menu } from '~/components/MantineOverlays';
import { useLocalStorage } from '@mantine/hooks';
import type { IconProps } from '@tabler/icons-react';
import {
  IconAlertTriangle,
  IconBolt,
  IconBookmark,
  IconBrandWechat,
  IconPencil,
  IconBrush,
  IconChevronDown,
  IconChevronUp,
  IconDotsVertical,
  IconDownload,
  IconFlag,
  IconInfoCircle,
  IconLayoutSidebarRightCollapse,
  IconLayoutSidebarRightExpand,
  IconPhoto,
  IconShare3,
} from '@tabler/icons-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useIsomorphicLayoutEffect } from '~/hooks/useIsomorphicLayoutEffect';
import {
  StorylineChapterDescription,
  StorylineStageOverlay,
  StorylineToolbarChip,
} from '~/components/Storyline/StorylineDetail';
import { StorylineChapterRail } from '~/components/Storyline/StorylineChapterRail';
import { useStorylineMode } from '~/components/Storyline/StorylineModeProvider';
import {
  getStorylineStep,
  withStorylineNavigation,
} from '~/components/Storyline/storyline-mode.utils';
import { useRouter } from 'next/router';
import clsx from 'clsx';
import {
  STICKER_HIGHLIGHT_PARAM,
  STICKER_REVEAL_PARAM,
  stickerHighlightRequested,
  stickerRevealRequested,
} from '~/components/Placement/queue-routes';
import { useStickerHighlight } from '~/store/sticker-highlight.store';
import { useStickerRevealParam } from '~/store/sticker-reveal.store';
import { env } from '~/env/client';
import { AdhesiveAd, ImageDetailFooterAd, useBottomAdHidden } from '~/components/Ads/AdhesiveAd';
import { AdSide } from '~/components/Ads/AdPlacements';
import { NoAdsOnPage } from '~/components/Ads/AdsProvider';
import { AlertWithIcon } from '~/components/AlertWithIcon/AlertWithIcon';
import { NotFound } from '~/components/AppLayout/NotFound';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { InteractiveTipBuzzButton } from '~/components/Buzz/InteractiveTipBuzzButton';
import { CarouselIndicators } from '~/components/Carousel/CarouselIndicators';
import { contestCollectionReactionsHidden } from '~/components/Collections/collection.utils';
import { SmartCreatorCard } from '~/components/CreatorCard/CreatorCard';
import { DaysFromNow } from '~/components/Dates/DaysFromNow';
import { OwnerBlockedImageNotice } from '~/components/Image/DetailV2/OwnerBlockedImageNotice';
import { openAddToCollectionModal } from '~/components/Dialog/triggers/add-to-collection';
import { openReportModal } from '~/components/Dialog/triggers/report';
import type { EdgeVideoRef } from '~/components/EdgeMedia/EdgeVideo';
import { EntityCollaboratorList } from '~/components/EntityCollaborator/EntityCollaboratorList';
import { PostingToModel3DCard } from '~/components/Model3D/Posting/PostingToModel3DCard';
import { ImageContextMenu } from '~/components/Image/ContextMenu/ImageContextMenu';
import { ReportChapterMenuItem } from '~/components/Storyline/ReportChapterMenuItem';
import { StorylineChapterRemoveItem } from '~/components/Storyline/StorylineChapterRemoveItem';
import { CommentSection } from '~/components/CommentsV3/CommentSection';
import { useImageDetailContext } from '~/components/Image/Detail/ImageDetailProvider';
import { anchorImageIndex } from '~/components/Image/Detail/detail-items';
import { TextSlideMenu } from '~/components/Image/DetailV2/TextSlideMenu';
import { trpc } from '~/utils/trpc';
import { useCarouselUrlSync } from '~/components/Image/DetailV2/useCarouselUrlSync';
import { CollapsibleCard } from '~/components/Image/DetailV2/CollapsibleCard';
import { ImageDetailPostCard } from '~/components/Image/DetailV2/ImageDetailPostCard';
import { ImageContestCollectionDetails } from '~/components/Image/DetailV2/ImageContestCollectionDetails';
import { ImageDetailCarousel } from '~/components/Image/DetailV2/ImageDetailCarousel';
import {
  ReviewWorkImageDetail,
  type ReviewWork,
} from '~/components/Image/DetailV2/ReviewWorkImageDetail';
import { isImageDetailPoiHidden } from '~/components/Image/DetailV2/image-detail-main-media';
import { ImageExternalMeta } from '~/components/Image/DetailV2/ImageExternalMeta';
import { ImageGenerationData } from '~/components/Image/DetailV2/ImageGenerationData';
import { ImageDiscussionCard } from '~/components/Image/DetailV2/ImageDiscussionCard';
import { ImageExploreCard } from '~/components/Image/DetailV2/ImageExploreCard';
import { ImageHowMadeCard } from '~/components/Image/DetailV2/ImageHowMadeCard';
import { ImageDetailPostSummary } from '~/components/Image/DetailV2/ImageDetailPostSummary';
import { ImageSidebarEventsProvider } from '~/components/Image/DetailV2/ImageSidebarEvents';
import { ImagePublishedWithApp } from '~/components/Image/DetailV2/ImagePublishedWithApp';
import { RemixGalleryCard } from '~/components/RemixGallery/RemixGalleryCard';
import { ImageProcess } from '~/components/Image/DetailV2/ImageProcess';
import { ImageRemixOfDetails } from '~/components/Image/DetailV2/ImageRemixOfDetails';
import { DownloadImage } from '~/components/Image/DownloadImage';
import { useImageContestCollectionDetails } from '~/components/Image/image.utils';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { StickerPlacementBar } from '~/components/Sticker/StickerPlacementBar';
import {
  HatTurfDetailBadge,
  HatTurfDetailControls,
} from '~/components/HatTurf/detail/HatTurfDetailControls';
import {
  HatTurfDetailProvider,
  HatTurfDetailReset,
  takesHats,
} from '~/components/HatTurf/detail/HatTurfDetailProvider';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { Gated } from '~/components/Gated/Gated';
import { PageLoader } from '~/components/PageLoader/PageLoader';
import { useSsrDeferredShell } from '~/hooks/useSsrDeferredShell';
import { buildBreadcrumbSchema } from '~/components/Meta/site-schema';
import { buildImageMediaSchema } from '~/components/Image/DetailV2/image-media-schema';
import { imageDetailGateLevel } from '~/components/Image/DetailV2/image-detail-gate';
import { NextLink } from '~/components/NextLink/NextLink';
import { Metrics } from '~/components/Metrics';
import { Reactions } from '~/components/Reaction/Reactions';
import { useReactionNudgeClass } from '~/components/HatTurf/reaction-nudge';
import { ImageReactorsPreview } from '~/components/Reaction/ImageReactorsPreview';
import { ReactionSettingsProvider } from '~/components/Reaction/ReactionSettingsProvider';
import { ShareButton } from '~/components/ShareButton/ShareButton';
import { TrackView } from '~/components/TrackView/TrackView';
import { VotableTags } from '~/components/VotableTags/VotableTags';
import { useCarouselNavigation } from '~/hooks/useCarouselNavigation';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useIsMobile, useIsMobileDevice } from '~/hooks/useIsMobile';
import { BrowsingSettingsAddonsProvider } from '~/providers/BrowsingSettingsAddonsProvider';
import { ReportEntity } from '~/shared/utils/report-helpers';
import { getIsSafeBrowsingLevel } from '~/shared/constants/browsingLevel.constants';
import { DELETE_AFTER_REVIEW_MESSAGE } from '~/shared/constants/delete-after-review.constants';
import { Availability, CollectionType, EntityType } from '~/shared/utils/prisma/enums';
import { RemixMenu, isRemixMenuVisible } from '~/components/Image/Remix/RemixMenu';
import { useRemixTrayClearanceRef } from '~/store/remix-tray-clearance.store';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { ClientOnlySection } from '~/components/ClientOnlySection/ClientOnlySection';
import { isSongDetail } from '~/components/Music/SongDetail/SongDetailStage';
import { SongContextMenu } from '~/components/Music/SongContextMenu';
import { songTitle } from '~/server/services/audio-scan/song-title';
import { songPageMeta } from '~/components/Music/SongDetail/song-page-meta';
import { SongMoreFromCard } from '~/components/Music/SongDetail/SongMoreFromCard';
import { SongStageBackdrop } from '~/components/Music/SongDetail/SongStageBackdrop';
import { SongUpNextButton } from '~/components/Music/SongDetail/SongUpNextButton';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { RESTRICTED_IMAGE_REASON } from '~/shared/utils/restricted-image';

const PREFETCH_THRESHOLD = 5;

const sharedBadgeProps: Partial<Omit<BadgeProps, 'children'>> = {
  variant: 'filled',
  color: 'gray',
  className: 'h-9 min-w-9 rounded-full normal-case',
  classNames: { label: 'flex gap-1 items-center' },
};

const sharedButtonProps: Partial<Omit<ButtonProps, 'children'>> = {
  variant: 'filled',
  color: 'gray',
  className: 'h-9 min-w-9 rounded-full normal-case',
  classNames: { label: 'flex gap-1 items-center' },
  px: 10,
};

const sharedActionIconProps: Partial<Omit<ActionIconProps, 'children'>> = {
  variant: 'filled',
  color: 'gray',
  className: 'h-9 w-9 rounded-full',
};

const sharedIconProps: IconProps = {
  size: 18,
  stroke: 2,
  color: 'white',
};

export function ImageDetail2({ deferredSsr }: { deferredSsr?: boolean } = {}) {
  const { images } = useImageDetailContext();
  return (
    <HatTurfDetailProvider images={images}>
      <ImageDetail2Content deferredSsr={deferredSsr} />
    </HatTurfDetailProvider>
  );
}

// `expandFor` and the sidebar key on a number: a comment id, or this for the comments as a whole.
const COMMENTS_LINK = -1;
// What sits above the Discussion (tags, the post, generation data) loads after it lands.
const HOLD_DISCUSSION_MS = 3000;

/**
 * The scroll container `element` is in. A scroll area that has not measured yet has `overflow:
 * hidden`, and still scrolls from script.
 */
function nearestScrollContainer(element: HTMLElement) {
  let node = element.parentElement;
  while (node && ['visible', 'clip'].includes(getComputedStyle(node).overflowY))
    node = node.parentElement;
  return node;
}

/**
 * Scrolls the sidebar (the sheet on a phone) to the Discussion for `imageId`, and holds it there
 * while the sections around it load, until the reader scrolls or a few seconds pass. Only the
 * nearest scroll area moves: `scrollIntoView` would also scroll the stage's clipped containers.
 *
 * While it holds, the column is padded by a whole scroll area, so nothing below the Discussion
 * shrinking can pull it down: a resize observer corrects that only a frame later when another
 * observer's resize came first in the frame. The hold's end trims the padding to what still keeps
 * the Discussion at the top.
 */
function useLandOnDiscussion(target: HTMLDivElement | null, imageId: number | undefined) {
  // Before paint, so the first frame the Discussion is in is already landed; a detail mounted again
  // (the creator's songs replacing a lone song) lands in place.
  useIsomorphicLayoutEffect(() => {
    const column = target?.parentElement;
    if (imageId === undefined || !target || !column) return;
    const basePadding = parseFloat(getComputedStyle(column).paddingBottom);
    let frame = 0;
    const land = () => {
      const scroller = nearestScrollContainer(target);
      if (!scroller) {
        // Hidden until there is one to scroll, retried each frame.
        column.style.visibility = 'hidden';
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(land);
        return;
      }
      column.style.paddingBottom = `${basePadding + scroller.clientHeight}px`;
      scroller.scrollTop +=
        target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      column.style.visibility = '';
    };
    land();
    const observer = new ResizeObserver(land);
    observer.observe(column);
    observer.observe(target);
    let holding = true;
    const stop = () => {
      if (!holding) return;
      holding = false;
      observer.disconnect();
      cancelAnimationFrame(frame);
      column.style.visibility = '';
      const scroller = nearestScrollContainer(target);
      if (!scroller) return;
      const padding = parseFloat(column.style.paddingBottom) || basePadding;
      const below =
        column.getBoundingClientRect().bottom -
        target.getBoundingClientRect().top -
        (padding - basePadding);
      const short = scroller.clientHeight - below;
      column.style.paddingBottom = short > 0 ? `${basePadding + short}px` : '';
    };
    const timer = setTimeout(stop, HOLD_DISCUSSION_MS);
    const readerEvents = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    for (const event of readerEvents) window.addEventListener(event, stop, { passive: true });
    return () => {
      stop();
      clearTimeout(timer);
      for (const event of readerEvents) window.removeEventListener(event, stop);
      column.style.paddingBottom = '';
    };
  }, [target, imageId]);
}

function ImageDetail2Content({ deferredSsr }: { deferredSsr?: boolean }) {
  const theme = useMantineTheme();
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const {
    images,
    items,
    active,
    close,
    toggleInfo,
    shareUrl,
    connect,
    navigateTo,
    loadMore,
    hasMore,
    index,
    collection,
    hideReactions,
    highlight,
    comments,
  } = useImageDetailContext();

  const [storedSidebarOpen, setSidebarOpen] = useLocalStorage({
    key: `image-detail-open`,
    defaultValue: true,
  });
  // A link to a comment (`?highlight=`, as the music player's timed comments open it) shows the
  // sidebar the comment is in, even when the reader folded it away; from the first render, since
  // the comment section scrolls to it on mount.
  // A link to the comments (`?comments=1`, the phone player's comments button) does the same.
  const linkedTo = highlight ?? (comments ? COMMENTS_LINK : undefined);
  const [sidebarShownFor, setSidebarShownFor] = useState<number>();
  const showingHighlight = linkedTo !== undefined && linkedTo !== sidebarShownFor;
  const sidebarOpen = storedSidebarOpen || showingHighlight;
  useEffect(() => {
    if (!showingHighlight) return;
    setSidebarOpen(true);
    setSidebarShownFor(linkedTo);
  }, [showingHighlight, linkedTo, setSidebarOpen]);

  // Here rather than in the overlay: the overlay is behind the `safe` gate in
  // the carousel, so on a blurred image it never mounts and the link would
  // silently do nothing on exactly the images where the reveal matters most.
  //
  // 🔴 `next/router`, NOT the browser router, and deliberately. Every writer of
  // this param — the queue's `target="_blank"` link and the notification — is a
  // real page load, which is the only case `router.query` sees. Reading the
  // browser router instead would also cover a routed dialog opened over a feed,
  // and would flip `forced` on every carousel settle, which re-renders every
  // subscriber of the reveal store and writes localStorage each time (persist
  // does not diff). If a routed-dialog writer ever appears, that is the cost to
  // solve, and the answer is a second non-persisted store rather than a guard
  // inside the effect.
  const { query: routerQuery } = useRouter();
  useStickerRevealParam(stickerRevealRequested(routerQuery[STICKER_REVEAL_PARAM]));
  useStickerHighlight(stickerHighlightRequested(routerQuery[STICKER_HIGHLIGHT_PARAM]));

  const videoRef = useRef<EdgeVideoRef | null>(null);
  const adContainerRef = useRef<HTMLDivElement | null>(null);

  const carouselNavigation = useCarouselNavigation({ items, initialIndex: index });

  const storyline = useStorylineMode();
  // The header's `@max-md`, for the ⋯ menu, which is portaled out of the container.
  const narrowStage = useIsMobile({ breakpoint: 'md' });
  // Device, not stage width: matches AdhesiveAd's own gate.
  const mobileDevice = useIsMobileDevice();
  const bottomAdHidden = useBottomAdHidden();
  const isLastImage = getStorylineStep(carouselNavigation.index, items.length, 'next') === 'end';
  const navigation = withStorylineNavigation(
    carouselNavigation,
    items.length,
    storyline.active ? () => storyline.setEndOpen(true) : undefined,
    storyline.active && storyline.endOpen ? () => storyline.setEndOpen(false) : undefined
  );

  const settle = useCarouselUrlSync({
    items,
    index,
    navigate: navigateTo,
    carouselIndex: carouselNavigation.index,
    carouselNavigate: carouselNavigation.navigate,
  });
  const handleSettle = (settledIndex: number) => {
    if (!settle(settledIndex)) return;
    // keep a runway ahead of the viewer so arrow/swipe navigation doesn't
    // dead-end (and loop back) at the edge of the loaded page
    if (hasMore && settledIndex >= items.length - PREFETCH_THRESHOLD) loadMore();
  };

  // On a text slide, `image` is the slide's anchor (the image its URL names) and `text` the slide;
  // everything about the image itself is left off. With no text items this is `images[index]`.
  const current = items[carouselNavigation.index];
  const text = current?.type === 'text' ? current.text : undefined;
  const anchorItem = items[anchorImageIndex(items, carouselNavigation.index)];
  const image = anchorItem?.type === 'image' ? anchorItem.image : undefined;
  // State, not a ref: the sidebar's tail mounts after the detail does. Held only for a link to
  // the comments, so other details don't render again when it mounts.
  const [discussion, setDiscussion] = useState<HTMLDivElement | null>(null);
  useLandOnDiscussion(discussion, comments && !text ? image?.id : undefined);
  const { data: textPost } = trpc.post.get.useQuery({ id: text?.postId ?? 0 }, { enabled: !!text });

  const railChapterIds = useMemo(
    () =>
      storyline.active
        ? items.map((item) =>
            item.type === 'image'
              ? storyline.chapterIdOfImage(item.image.id)
              : storyline.chapterIdOfPost(item.text.postId)
          )
        : undefined,
    [storyline, items]
  );

  // The address bar trails the carousel until it settles, so share the image
  // that's actually on screen rather than whatever the URL still says.
  const imageShareUrl = useMemo(() => {
    if (!image || text || items[index]?.key === current?.key) return shareUrl;
    const [, queryString] = shareUrl.split('?');
    return queryString ? `/images/${image.id}?${queryString}` : `/images/${image.id}`;
  }, [shareUrl, image, text, items, index, current?.key]);

  const { collectionItems, post } = useImageContestCollectionDetails(
    { id: image?.id as number },
    { enabled: !!image?.id }
  );
  const deferredShell = useSsrDeferredShell(deferredSsr);
  const trayClearanceRef = useRemixTrayClearanceRef();

  if (!image) return <NotFound />;
  // Avoid showing POI images to non-mods non owners.
  if (isImageDetailPoiHidden(image, currentUser)) return <NotFound />;
  // Only `image.get` carries it; a feed item never does.
  const reviewWork = 'reviewWork' in image ? (image.reviewWork as ReviewWork | null) : null;
  if (reviewWork)
    return (
      <ReviewWorkImageDetail
        image={image}
        reviewWork={reviewWork}
        close={close}
        shareUrl={imageShareUrl}
        stage={
          <ImageDetailCarousel
            images={images}
            items={items}
            textUserId={image.user.id}
            videoRef={videoRef}
            connect={connect}
            onSettle={handleSettle}
            loop={false}
            {...navigation}
          />
        }
      />
    );

  const actualCollection = collection || collectionItems[0]?.collection;
  const forcedBrowsingLevel = actualCollection?.metadata?.forcedBrowsingLevel;
  const nsfw = !getIsSafeBrowsingLevel(image.nsfwLevel);
  const hideAds = (image.poi || image.minor || actualCollection?.metadata?.hideAds) ?? false;

  const handleSaveClick = () =>
    openAddToCollectionModal({ props: { imageId: image.id, type: CollectionType.Image } });

  const handleReportClick = () => {
    openReportModal({
      entityType: ReportEntity.Image,
      entityId: image.id,
      // A song report carries a time in the song, which the server requires.
      ...(isSong && {
        song: {
          durationSec: storedSongDurationSec(
            image.metadata && 'duration' in image.metadata ? image.metadata.duration : undefined
          ),
        },
      }),
    });
  };

  const handleSidebarToggle = () => setSidebarOpen((o) => !o);

  const isOwner = currentUser?.id === image.user.id;
  // Only `image.get` carries it; a feed item never does.
  const deleteAfterReview = 'deleteAfterReview' in image && !!image.deleteAfterReview;
  const canRemix = isRemixMenuVisible(image);
  const isSong = isSongDetail(image, features);
  const downloadTitle = isSong ? songTitle(image.metadata) : undefined;

  const IconChevron = !active ? IconChevronUp : IconChevronDown;
  const IconLayoutSidebarRight = !sidebarOpen
    ? IconLayoutSidebarRightExpand
    : IconLayoutSidebarRightCollapse;

  const reactionsHidden =
    hideReactions || collectionItems.some((ci) => contestCollectionReactionsHidden(ci.collection));

  const pillStyling =
    (h: number) =>
    (_reaction: unknown, hasReacted?: boolean): Omit<ButtonProps, 'onClick'> & BadgeProps => ({
      radius: 'xl',
      variant: 'light',
      px: undefined,
      pl: 4,
      pr: 8,
      h,
      style: {
        color: 'white',
        background: hasReacted ? rgba(theme.colors.blue[4], 0.4) : rgba(theme.colors.gray[8], 0.4),
      },
    });

  // `withStoryline` is the desktop toolbar; without it, the phone's bottom bar, where Remix and
  // Save are icon-only circles so the hat button and sticker pill fit beside them.
  const renderLeftImageControls = (withStoryline: boolean) => (
    <>
      {canRemix && !text && (
        <RemixMenu image={image} source="remix:image">
          {withStoryline ? (
            <Button {...sharedButtonProps} color="blue" data-activity="remix:image">
              <Group gap={4} wrap="nowrap">
                <IconBrush size={16} />
                <Text size="xs">Remix</Text>
              </Group>
            </Button>
          ) : (
            <LegacyActionIcon
              {...sharedActionIconProps}
              color="blue"
              data-activity="remix:image"
              aria-label="Remix"
            >
              <IconBrush {...sharedIconProps} />
            </LegacyActionIcon>
          )}
        </RemixMenu>
      )}
      {text ? null : withStoryline ? (
        <Button {...sharedButtonProps} onClick={handleSaveClick}>
          <IconBookmark {...sharedIconProps} />
          <Text size="xs" align="center" fw={500}>
            Save
          </Text>
        </Button>
      ) : (
        <LegacyActionIcon {...sharedActionIconProps} onClick={handleSaveClick} aria-label="Save">
          <IconBookmark {...sharedIconProps} />
        </LegacyActionIcon>
      )}
      {withStoryline && (
        <StorylineToolbarChip
          imageId={image.id}
          postId={text?.postId ?? image.postId ?? null}
          textPostId={text?.postId}
          placement="toolbar"
        />
      )}
      {(text?.postId ?? image.postId) && (
        <NextLink
          href={`/posts/${text?.postId ?? image.postId}`}
          className="hidden @md:block"
          onClick={() => {
            if (videoRef.current) videoRef.current.stop();
          }}
        >
          <Button {...sharedButtonProps}>
            <IconPhoto {...sharedIconProps} />
            <Text size="xs" align="center" fw={500}>
              View Post
            </Text>
          </Button>
        </NextLink>
      )}
      {/* On a phone the Buzz chip in the reaction row is the tip button, unless reactions are
          hidden: the chip goes with them, so the bar keeps a Tip circle. */}
      {!text && !withStoryline && reactionsHidden && !image.poi && (
        // The wrapper is the button; the circle inside it is a plain badge.
        <InteractiveTipBuzzButton
          toUserId={image.user.id}
          entityId={image.id}
          entityType="Image"
          aria-label="Tip"
          data-testid="image-detail-tip"
        >
          <Badge {...sharedBadgeProps} px={0} w={36}>
            <IconBolt size={18} fill={theme.colors.accent[5]} color={theme.colors.accent[5]} />
          </Badge>
        </InteractiveTipBuzzButton>
      )}
      {!text && withStoryline && !image.poi && (
        <InteractiveTipBuzzButton toUserId={image.user.id} entityId={image.id} entityType="Image">
          <Badge
            {...sharedBadgeProps}
            data-testid="image-detail-tip"
            pr={12}
            style={{
              fontSize: 12,
              fontWeight: 600,
              lineHeight: 1.5,
              color: theme.colors.accent[5],
            }}
          >
            <IconBolt size={14} fill="currentColor" />
            Tip
          </Badge>
        </InteractiveTipBuzzButton>
      )}
      {/* On a phone the badge is in the top toolbar, by Close, and the hat button is here. */}
      {!text && withStoryline && !narrowStage && takesHats(image) && (
        <HatTurfDetailBadge imageId={image.id} />
      )}
      {!text && !withStoryline && narrowStage && takesHats(image) && (
        <HatTurfDetailControls imageId={image.id} large />
      )}
      {/* Off the reaction row on a phone: beside the reactions it squeezed their counts. Not on a
          song: a sticker can't be placed on one yet. */}
      {!text && !withStoryline && narrowStage && !isSong && (
        <ReactionSettingsProvider settings={{ buttonStyling: pillStyling(36) }}>
          <StickerPlacementBar imageId={image.id} imageNsfwLevel={image.nsfwLevel} />
        </ReactionSettingsProvider>
      )}
    </>
  );

  const isVideo = image?.type === 'video';
  const title = `${isVideo ? 'Video' : isSong ? 'Song' : 'Image'} posted ${
    image.user.username ? `by ${image.user.username}` : 'to civitai'
  }`;

  const songMeta = isSong ? songPageMeta(image) : undefined;
  const mediaSchema = buildImageMediaSchema({ image, title, baseUrl: env.NEXT_PUBLIC_BASE_URL });

  // One `<Gated>` (rating gate and `<head>`) for the full page and for the shell.
  const gatedProps = {
    contentNsfwLevel: imageDetailGateLevel(image, forcedBrowsingLevel),
    bypassRating: isOwner || !!currentUser?.isModerator,
    meta: {
      // A song brings its own title (songPageMeta); everything else uses the generic one. Spreading
      // after a literal `title` is a TS2783 error in the prod build.
      ...(songMeta ?? {
        title,
        images: image,
        ogEndpoint: `/api/og?type=image&id=${image.id}`,
        schema: mediaSchema,
      }),
      canonical: `/images/${image.id}`,
      breadcrumb: buildBreadcrumbSchema(env.NEXT_PUBLIC_BASE_URL ?? '', [
        isSong
          ? { name: 'Music', path: '/music' }
          : { name: isVideo ? 'Videos' : 'Images', path: isVideo ? '/videos' : '/images' },
        { name: title },
      ]),
      // Deindexed on every domain, videos included. The only per-page text is the prompt, which
      // stays out of search snippets, and indexed safe videos earned effectively no search
      // traffic over 2.5 months (GSC, Sep 2026). Video results come from the model, post and
      // article pages that embed the media — don't re-enable this without new evidence.
      deIndex: true,
    },
  };

  // `ssrSignedInSkipPrefetchImages`: getServerSideProps prefetched the image, its contest details
  // and the hidden preferences (so a deleted, hidden or blocked image is already NotFound above),
  // so the server renders the gate and `<head>` with a loader in place of the content. The
  // hydrating render matches it; the content then renders as it does after a client-side
  // navigation, with the generation data loading in place.
  if (deferredShell) {
    return (
      <Gated {...gatedProps}>
        <PageLoader />
      </Gated>
    );
  }

  return (
    <Gated {...gatedProps}>
      <TrackView entityId={image.id} entityType="Image" type="ImageView" nsfw={nsfw} />
      <HatTurfDetailReset imageId={image.id} />
      <BrowsingLevelProvider browsingLevel={image.nsfwLevel}>
        <BrowsingSettingsAddonsProvider>
          <div className="flex size-full max-h-full max-w-full flex-col overflow-hidden bg-gray-2 dark:bg-dark-9">
            <div className="relative flex flex-1 overflow-hidden">
              <div
                className={clsx(
                  'relative flex min-w-0 flex-1 flex-col @max-md:pb-[calc(60px+var(--safe-area-inset-bottom-unpaid))]',
                  isSong && 'isolate'
                )}
              >
                <ImageGuard2 image={image} explain={false}>
                  {(show) => (
                    <>
                      {isSong && show && <SongStageBackdrop songId={image.id} />}
                      {/* HEADER */}
                      <div className="flex justify-between gap-3 p-3 @md:gap-8">
                        <div className="flex shrink-0 items-center gap-1">
                          <CloseButton
                            onClick={close}
                            variant="filled"
                            className="size-9 rounded-full"
                            data-testid="image-detail-close"
                          />
                          {!text && narrowStage && takesHats(image) && (
                            <HatTurfDetailBadge imageId={image.id} />
                          )}
                          {!text && (
                            <ImageGuard2.BlurToggle
                              {...sharedBadgeProps}
                              className={clsx('@md:hidden', sharedBadgeProps.className)}
                            />
                          )}
                        </div>
                        {/* One line on a phone: a wrapped row shrinks the image under it. */}
                        <div className="flex flex-1 flex-wrap justify-between gap-1 @max-md:min-w-0 @max-md:flex-nowrap">
                          <div className="flex min-w-0 items-center @md:hidden">
                            <StorylineToolbarChip
                              imageId={image.id}
                              postId={text?.postId ?? image.postId ?? null}
                              textPostId={text?.postId}
                              placement="mobile"
                            />
                          </div>
                          <div className="flex items-center gap-1 @max-md:hidden">
                            {!text && <ImageGuard2.BlurToggle {...sharedBadgeProps} />}
                            {renderLeftImageControls(true)}
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            {isSong && <SongUpNextButton buttonProps={sharedButtonProps} />}
                            {/* Disable view count  */}
                            {/* <Badge {...sharedBadgeProps}>
                        <IconEye {...sharedIconProps} />
                        <Text size="xs" align="center" fw={500}>
                          {abbreviateNumber(image.stats?.viewCountAllTime ?? 0)}
                        </Text>
                      </Badge> */}
                            {/* Wraps the ⋯ menu so a download outlives the menu closing. On a phone, Download is in
                                the menu, and so is Report image. */}
                            {text ? (
                              <>
                                {textPost && textPost.user.id === currentUser?.id && (
                                  <NextLink
                                    href={`/posts/${text.postId}/edit`}
                                    aria-label="Edit text"
                                    data-testid="text-slide-edit"
                                  >
                                    <LegacyActionIcon {...sharedActionIconProps}>
                                      <IconPencil {...sharedIconProps} />
                                    </LegacyActionIcon>
                                  </NextLink>
                                )}
                                <ShareButton url={imageShareUrl} title={title}>
                                  <LegacyActionIcon {...sharedActionIconProps}>
                                    <IconShare3 {...sharedIconProps} />
                                  </LegacyActionIcon>
                                </ShareButton>
                                <TextSlideMenu
                                  postId={text.postId}
                                  textId={text.id}
                                  authorId={textPost?.user.id}
                                >
                                  <LegacyActionIcon {...sharedActionIconProps}>
                                    <IconDotsVertical {...sharedIconProps} />
                                  </LegacyActionIcon>
                                </TextSlideMenu>
                              </>
                            ) : (
                              <DownloadImage
                                src={image.url}
                                type={image.type}
                                name={image.name}
                                title={downloadTitle}
                              >
                                {({ onClick: download, isLoading: downloading, progress }) => (
                                  <>
                                    {/* `url` is null when the media is withheld from this viewer. */}
                                    {!!image.url && (
                                      <LegacyActionIcon
                                        {...sharedActionIconProps}
                                        className={clsx(
                                          sharedActionIconProps.className,
                                          '@max-md:hidden'
                                        )}
                                        onClick={download}
                                        loading={downloading && progress === 0}
                                      >
                                        {downloading && progress > 0 && (
                                          <RingProgress
                                            size={36}
                                            sections={[{ value: progress, color: 'blue' }]}
                                            thickness={4}
                                          />
                                        )}
                                        {!downloading && <IconDownload {...sharedIconProps} />}
                                      </LegacyActionIcon>
                                    )}
                                    <ShareButton
                                      url={imageShareUrl}
                                      title={title}
                                      collect={{
                                        type: isSong ? CollectionType.Music : CollectionType.Image,
                                        imageId: image.id,
                                      }}
                                    >
                                      <LegacyActionIcon {...sharedActionIconProps}>
                                        <IconShare3 {...sharedIconProps} />
                                      </LegacyActionIcon>
                                    </ShareButton>
                                    <LoginRedirect reason={'report-content'}>
                                      <LegacyActionIcon
                                        {...sharedActionIconProps}
                                        className={clsx(
                                          sharedActionIconProps.className,
                                          '@max-md:hidden'
                                        )}
                                        onClick={handleReportClick}
                                      >
                                        <IconFlag {...sharedIconProps} />
                                      </LegacyActionIcon>
                                    </LoginRedirect>
                                    {isSong ? (
                                      <SongContextMenu
                                        image={image}
                                        additionalMenuItems={
                                          <>
                                            {narrowStage && !!image.url && (
                                              <Menu.Item
                                                leftSection={
                                                  <IconDownload size={14} stroke={1.5} />
                                                }
                                                onClick={download}
                                                disabled={downloading}
                                                closeMenuOnClick={false}
                                              >
                                                {!downloading
                                                  ? 'Download'
                                                  : Number.isFinite(progress) && progress > 0
                                                  ? `Downloading ${Math.round(progress)}%`
                                                  : 'Downloading…'}
                                              </Menu.Item>
                                            )}
                                            {storyline.active &&
                                              !isOwner &&
                                              !!image.postId &&
                                              storyline.chapterIdOfImage(image.id) !==
                                                undefined && (
                                                <ReportChapterMenuItem postId={image.postId} />
                                              )}
                                            <StorylineChapterRemoveItem imageId={image.id} />
                                          </>
                                        }
                                      />
                                    ) : (
                                      <ImageContextMenu
                                        image={image}
                                        additionalMenuItems={
                                          <>
                                            {narrowStage && !!image.url && (
                                              <Menu.Item
                                                leftSection={
                                                  <IconDownload size={14} stroke={1.5} />
                                                }
                                                onClick={download}
                                                disabled={downloading}
                                                closeMenuOnClick={false}
                                              >
                                                {!downloading
                                                  ? 'Download'
                                                  : Number.isFinite(progress) && progress > 0
                                                  ? `Downloading ${Math.round(progress)}%`
                                                  : 'Downloading…'}
                                              </Menu.Item>
                                            )}
                                            {storyline.active &&
                                              !isOwner &&
                                              !!image.postId &&
                                              storyline.chapterIdOfImage(image.id) !==
                                                undefined && (
                                                <ReportChapterMenuItem postId={image.postId} />
                                              )}
                                            <StorylineChapterRemoveItem imageId={image.id} />
                                          </>
                                        }
                                      >
                                        <LegacyActionIcon {...sharedActionIconProps}>
                                          <IconDotsVertical {...sharedIconProps} />
                                        </LegacyActionIcon>
                                      </ImageContextMenu>
                                    )}
                                  </>
                                )}
                              </DownloadImage>
                            )}
                          </div>
                        </div>
                        {/* A song's stage contrasts with the sidebar, so the toggle keeps the header's padding. */}
                        <div
                          className={clsx(
                            '@max-md:hidden',
                            sidebarOpen && (isSong ? 'ml-3' : '-mr-3 ml-3')
                          )}
                        >
                          <LegacyActionIcon
                            {...sharedActionIconProps}
                            onClick={handleSidebarToggle}
                            aria-label={sidebarOpen ? 'Hide details' : 'Show details'}
                            aria-expanded={sidebarOpen}
                          >
                            <IconLayoutSidebarRight {...sharedIconProps} />
                          </LegacyActionIcon>
                        </div>
                      </div>

                      {/* IMAGE CAROUSEL */}
                      <div className="relative flex min-h-0 flex-1 flex-col">
                        <ImageDetailCarousel
                          images={images}
                          items={items}
                          textUserId={textPost?.user.id ?? image.user.id}
                          videoRef={videoRef}
                          connect={connect}
                          onSettle={handleSettle}
                          loop={!storyline.active}
                          {...navigation}
                        />
                        <StorylineStageOverlay
                          isLastImage={isLastImage}
                          imageId={text ? undefined : image?.id}
                        />
                      </div>
                      {/* FOOTER */}
                      <div className="flex flex-col gap-3 p-3">
                        <StorylineChapterDescription
                          imageId={image?.id}
                          textPostId={text?.postId}
                        />
                        <div className={clsx('flex justify-center', text && 'hidden')}>
                          <ReactionSettingsProvider
                            settings={{
                              hideReactionCount: false,
                              hideReactions: reactionsHidden,
                              buttonStyling: pillStyling(30),
                            }}
                          >
                            <ImageDetailReactions image={image} />
                            {/* On a phone it is in the bottom bar. */}
                            {!narrowStage && !isSong && (
                              <StickerPlacementBar
                                imageId={image.id}
                                imageNsfwLevel={image.nsfwLevel}
                                className="ml-2"
                                historyDocked
                              />
                            )}
                            {!narrowStage && takesHats(image) && (
                              <div className="ml-2">
                                <HatTurfDetailControls imageId={image.id} />
                              </div>
                            )}
                          </ReactionSettingsProvider>
                        </div>
                        {storyline.active ? (
                          <StorylineChapterRail
                            storyline={storyline}
                            images={images}
                            chapterIds={railChapterIds}
                            index={carouselNavigation.index}
                            navigate={carouselNavigation.navigate}
                          />
                        ) : (
                          <CarouselIndicators {...carouselNavigation} />
                        )}
                        {/* {viewportHeight >= 1050 && (
                      <AdUnitImageDetailBanner />
                    )} */}
                      </div>
                    </>
                  )}
                </ImageGuard2>
                {!hideAds && !bottomAdHidden && mobileDevice !== true && <ImageDetailFooterAd />}
              </div>
              <div
                className={`@max-md:absolute @max-md:inset-0 ${
                  !active
                    ? // COLLAPSED, and on `/images/[imageId]` this 60px strip is the
                      // bottom of the layout viewport whenever no ad bar renders below
                      // it — the route passes `footer: null`, so
                      // nothing else is down there. The strip has to grow by the
                      // inset or its controls sit 12px above the physical bottom,
                      // i.e. inside the home indicator. Same expression as the
                      // header row's padding just below, so the strip stays exactly
                      // that row and no scroll content peeks under the indicator.
                      //
                      // `…-unpaid` and not the raw inset: when the ad bar DOES
                      // render it is the viewport bottom and pays for itself, and
                      // this panel is back to being an ordinary box above it.
                      '@max-md:translate-y-[calc(100%-60px-var(--safe-area-inset-bottom-unpaid))]'
                    : '@max-md:transition-transform'
                } @md:w-[450px] @md:min-w-[450px] ${
                  !sidebarOpen ? '@md:hidden' : ''
                } z-10 flex flex-col bg-gray-2 dark:bg-dark-9`}
                style={{ wordBreak: 'break-word' }}
                data-testid="image-detail-sheet"
              >
                {/* The padding is on the `!active` branch only. Expanded, this row
                    is at the TOP of the panel and the inset below it would be a
                    spurious 34px gap — over-payment, which is a defect here in
                    exactly the way under-payment is. */}
                <div
                  // Collapsed, this row is the bottom bar the Remix tray must not cover.
                  ref={!active ? trayClearanceRef : undefined}
                  className={`@max-md:shadow-topper flex items-center justify-between rounded-md p-3 @md:hidden ${
                    !active ? '@max-md:pb-[calc(0.75rem+var(--safe-area-inset-bottom-unpaid))]' : ''
                  }`}
                >
                  <div className="flex items-center gap-1">{renderLeftImageControls(false)}</div>
                  {text ? (
                    // A text's talk lives in this sheet, so the strip names it.
                    <Button
                      variant="light"
                      size="compact-md"
                      leftSection={<IconBrandWechat size={16} />}
                      rightSection={<IconChevron size={16} />}
                      onClick={toggleInfo}
                      data-testid="image-detail-chevron"
                    >
                      Discussion
                    </Button>
                  ) : (
                    <LegacyActionIcon
                      {...sharedActionIconProps}
                      onClick={toggleInfo}
                      data-testid="image-detail-chevron"
                    >
                      <IconChevron {...sharedIconProps} />
                    </LegacyActionIcon>
                  )}
                </div>
                <ScrollArea className="flex-1 p-3 py-0">
                  <div className="flex flex-col gap-3 py-3 @max-md:pt-0" ref={adContainerRef}>
                    <SmartCreatorCard
                      user={image.user}
                      subText={
                        <Text size="xs" c="dimmed">
                          {image.publishedAt || image.sortAt ? (
                            <>
                              Uploaded <DaysFromNow date={image.publishedAt || image.sortAt} />
                            </>
                          ) : (
                            'Not published'
                          )}
                        </Text>
                      }
                      tipBuzzEntityId={image.id}
                      tipBuzzEntityType="Image"
                      className="rounded-xl"
                      tipsEnabled={!image.poi && !text}
                    />
                    {/* Beside, not inside, the creator card: the card's subText sits
                        inside the profile link on the cosmetic-shop card, and an
                        anchor cannot nest in an anchor. */}
                    {!text && <ImagePublishedWithApp imageId={image.id} />}
                    {(text?.postId ?? image.postId) && (
                      <EntityCollaboratorList
                        entityId={(text?.postId ?? image.postId) as number}
                        entityType={EntityType.Post}
                        creatorCardProps={{
                          className: 'rounded-xl',
                          withActions: true,
                          tipsEnabled: !image.poi,
                        }}
                      />
                    )}
                    {!text && image.postId && (
                      // Durable data-gate: BOTH the `image.get` payload (direct
                      // image-page path) AND the feed payloads (getAllImages /
                      // getAllImagesIndex, the feed-modal path) now carry the
                      // visibility-checked `model3dId`, so the chip renders from
                      // the prop and never fires the ambient
                      // `model3d.getByPostId` query. A Meili-sourced feed item
                      // with no link resolves to `null` (chip hidden, no
                      // fallback), so the #2682 model3dFeed flag-gate is
                      // redundant now.
                      <PostingToModel3DCard
                        model3dId={(image as { model3dId?: number | null }).model3dId}
                        postId={image.postId}
                        label="Posted to 3D Model"
                      />
                    )}
                    {!text && (deleteAfterReview || image.needsReview) && isOwner && (
                      <AlertWithIcon
                        icon={<IconAlertTriangle />}
                        color="yellow"
                        iconColor="yellow"
                        title={
                          deleteAfterReview
                            ? 'Deletion pending'
                            : image.needsReview === 'appeal'
                            ? 'Under appeal'
                            : 'Flagged for review'
                        }
                        radius={0}
                        px="md"
                      >
                        {deleteAfterReview
                          ? DELETE_AFTER_REVIEW_MESSAGE
                          : image.needsReview === 'appeal'
                          ? `Your appeal has been submitted, but the image will remain hidden until it's reviewed by our moderators.`
                          : `This image won't be visible to other users until it's reviewed by our moderators.`}
                      </AlertWithIcon>
                    )}
                    {!text && ['AiNotVerified'].includes(image.blockedFor ?? '') && (
                      <AlertWithIcon
                        icon={<IconAlertTriangle />}
                        color="yellow"
                        iconColor="yellow"
                        title="Unable to verify AI generation"
                        radius={0}
                        px="md"
                      >
                        This image has been blocked because it is has received a NSFW rating and we
                        could not verify that it was generated using AI. To restore the image,
                        please update your post with metadata detailing the generation process
                        &ndash; such as the prompt, tools, and resources used.
                      </AlertWithIcon>
                    )}
                    {!text && isOwner && <OwnerBlockedImageNotice image={image} />}
                    {!text &&
                      (isOwner || currentUser?.isModerator) &&
                      'restricted' in image &&
                      image.restricted === true && (
                        <AlertWithIcon
                          icon={<IconAlertTriangle />}
                          color="orange"
                          iconColor="orange"
                          title="Restricted"
                          radius={0}
                          px="md"
                        >
                          {isOwner
                            ? `Hidden from everyone else, because ${RESTRICTED_IMAGE_REASON}. You still see it on pages built for you, such as your profile.`
                            : `Hidden from feeds, galleries and search (its uploader still sees it where the page is built for them), because ${RESTRICTED_IMAGE_REASON}. Moderators can still open it by id.`}
                        </AlertWithIcon>
                      )}
                    {!text && image.poi && (
                      <AlertWithIcon icon={<IconInfoCircle />} color="blue" iconColor="blue">
                        <Text>
                          This image was generated with AI and is based on the likeness of a real
                          person. It is not a photo, but because it depicts a real individual, it
                          cannot be monetized, used to display non-PG content, or shown alongside
                          mature material. For more information, see our{' '}
                          <Anchor href="/safety">Content Policies</Anchor>
                        </Text>
                      </AlertWithIcon>
                    )}
                    {!hideAds && <AdSide />}
                    {/* `ssr-client-only-sections`: the page is deindexed (see `deIndex` above), so
                        nothing below is read by search engines, and it is the tail of the sidebar,
                        so its arrival after hydration moves nothing above it. */}
                    <ClientOnlySection name="image-detail-sidebar" minHeight={320}>
                      {text ? (
                        <>
                          <ImageDetailPostCard post={textPost} />
                          <CollapsibleCard
                            title="Discussion"
                            icon={<IconBrandWechat />}
                            storageKey="discussion"
                          >
                            {textPost && (
                              <CommentSection
                                entityType="postText"
                                entityId={text.id}
                                ownerId={textPost.user.id}
                                title={null}
                                hideSort
                                borderless
                              />
                            )}
                          </CollapsibleCard>
                        </>
                      ) : (
                        <ImageSidebarEventsProvider
                          imageId={image.id}
                          howMade={!!features.imageDetailSidebarV2}
                        >
                          {features.imageDetailSidebarV2 && image.postId && (
                            <ImageDetailPostSummary imageId={image.id} postId={image.postId} />
                          )}
                          {!features.imageDetailSidebarV2 && (
                            <VotableTags
                              entityType="image"
                              entityId={image.id}
                              canAdd
                              collapsible
                              nsfwLevel={image.nsfwLevel}
                              mediaType={image.type}
                            />
                          )}
                          {!features.imageDetailSidebarV2 && <ImageDetailPostCard post={post} />}
                          {features.imageDetailSidebarV2 ? (
                            <ImageHowMadeCard imageId={image.id} />
                          ) : (
                            <>
                              <ImageProcess imageId={image.id} />
                              <ImageRemixOfDetails imageId={image.id} />
                            </>
                          )}
                          {/* Its copy and its entries are for images and videos. */}
                          {!features.imageDetailSidebarV2 && !isSong && (
                            <RemixGalleryCard imageId={image.id} />
                          )}
                          {!features.imageDetailSidebarV2 && (
                            <ImageGenerationData imageId={image.id} collapsible />
                          )}
                          {features.imageDetailSidebarV2 && (
                            <ImageExploreCard
                              key={image.id}
                              imageId={image.id}
                              isSong={isSong}
                              anchor={image}
                            />
                          )}
                          <div ref={comments ? setDiscussion : undefined}>
                            <ImageDiscussionCard
                              key={image.id}
                              imageId={image.id}
                              userId={image.user.id}
                              song={isSong ? image : undefined}
                              linkedTo={linkedTo}
                              likedBy={!!features.imageDetailSidebarV2 && isOwner}
                            />
                          </div>
                          {isSong && <SongMoreFromCard song={image} />}
                          <ImageContestCollectionDetails
                            key={currentUser?.id}
                            image={image}
                            isOwner={isOwner}
                            isModerator={currentUser?.isModerator}
                            userId={currentUser?.id}
                          />
                          <ImageExternalMeta imageId={image.id} />
                          {features.imageDetailSidebarV2 && (
                            <VotableTags
                              entityType="image"
                              entityId={image.id}
                              canAdd
                              variant="line"
                              nsfwLevel={image.nsfwLevel}
                              mediaType={image.type}
                            />
                          )}
                        </ImageSidebarEventsProvider>
                      )}
                    </ClientOnlySection>
                  </div>
                </ScrollArea>
              </div>
            </div>
            {hideAds ? <NoAdsOnPage /> : !bottomAdHidden && <AdhesiveAd />}
          </div>
        </BrowsingSettingsAddonsProvider>
      </BrowsingLevelProvider>
    </Gated>
  );
}

function ImageDetailReactions({
  image,
}: {
  image: ReturnType<typeof useImageDetailContext>['images'][number];
}) {
  const nudge = useReactionNudgeClass({
    imageId: image.id,
    ownerId: image.user.id,
    reactions: image.reactions,
  });
  const stats = useImageStatsFillIn(image.id, image.stats);
  return (
    <Metrics entityType="Image" entityId={image.id} initial={imageStatsToReactionMetrics(stats)}>
      {(metrics) => (
        <ImageReactorsPreview imageId={image.id} ownerId={image.user.id}>
          <Reactions
            entityId={image.id}
            entityType="image"
            reactions={image.reactions}
            metrics={metrics}
            metricsUnknown={stats?.statsUnknown}
            targetUserId={image.user.id}
            disableBuzzTip={image.poi}
            // Wrap, never shrink: a shrunk pill cuts its count off.
            className={clsx('flex-wrap', nudge)}
          />
        </ImageReactorsPreview>
      )}
    </Metrics>
  );
}
