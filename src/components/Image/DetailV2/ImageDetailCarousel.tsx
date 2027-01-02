import { useVideoControlStrip } from '~/components/EdgeMedia/video-control-strip';
import { useShowEventCosmetics } from '~/providers/BrowserSettingsProvider';
import { useLocalStorage } from '@mantine/hooks';
import type { ComponentProps } from 'react';
import { useState, useEffect, useRef, createContext, useContext } from 'react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { WithheldMedia } from '~/components/EdgeMedia/WithheldMedia';
import { useOptionalCivitaiSessionContext } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { RetractedMedia } from '~/components/RetractedMedia/RetractedMedia';
import { useRetractedMedia } from '~/components/RetractedMedia/retracted-media';
import { setMediaDragData } from '~/components/EdgeMedia/media-drag-data';
import { HatTurfDetailLayer } from '~/components/HatTurf/detail/HatTurfDetailLayer';
import { takesHats } from '~/components/HatTurf/detail/HatTurfDetailProvider';
import { ImageStickerOverlay } from '~/components/Sticker/ImageStickerOverlay';
import { useIsShippedLineTree } from '~/components/Events/TreeFarm/TreeCardBatchProvider';
import { isLineTreeOwner } from '~/components/Events/TreeFarm/tree-farm.utils';
import {
  STICKER_TIMELINE_SPACE,
  useStickerTimelineOpen,
} from '~/components/Sticker/StickerMotionEditor';
import { DrawnMediaHat } from '~/components/Cosmetics/EventDecoration/DrawnMediaHat';
import type { WornDecoration } from '~/components/Cosmetics/EventDecoration/EventDecorationOverlay';
import { shouldDisplayHtmlControls } from '~/components/EdgeMedia/EdgeMedia.util';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { ConnectProps } from '~/components/ImageGuard/ImageGuard2';
import { ImageGuardContent } from '~/components/ImageGuard/ImageGuard2';
import { guardLabelFor } from '~/components/Cards/SongCardArt';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import { useAspectRatioFit } from '~/hooks/useAspectRatioFit';
import { useResizeObserver } from '~/hooks/useResizeObserver';
import type { EdgeVideoRef } from '~/components/EdgeMedia/EdgeVideo';
import { useCarouselNavigation } from '~/hooks/useCarouselNavigation';
import { UnstyledButton } from '@mantine/core';
import { isAdjacent } from '~/components/Image/DetailV2/image-detail-carousel.utils';
import { imageDetailMediaProps } from '~/components/Image/DetailV2/image-detail-main-media';
import type { MediaType } from '~/shared/utils/prisma/enums';
import type { ImageMetadata, VideoMetadata } from '~/server/schema/media.schema';
import type { EmblaCarouselType } from 'embla-carousel';
import { Embla } from '~/components/EmblaCarousel/EmblaCarousel';
import { SongDetailStage } from '~/components/Music/SongDetail/SongDetailStage';
import type { DetailText } from '~/components/Image/Detail/detail-items';
import { TextSlide } from '~/components/Image/DetailV2/TextSlide';
import { allowNativeDragStart, watchTouchDrag } from '~/components/EmblaCarousel/watchTouchDrag';
import { IconDownload } from '@tabler/icons-react';
import { DownloadImage } from '~/components/Image/DownloadImage';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { releaseIdleReaders } from '~/components/EdgeMedia/seamless-loop/input-registry';
import { loadMediabunny } from '~/components/EdgeMedia/seamless-loop/seamless-loop-engine';
import { SEAMLESS_BAR_BUTTON_CLASS } from '~/components/EdgeMedia/seamless-loop/SeamlessControlBar';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import { isEdgeUrlPassthrough } from '~/shared/utils/edge-url-passthrough';

/** The largest file the seamless player buffers whole; larger ones keep `<video loop>`. */
const SEAMLESS_LOOP_MAX_BYTES = 128 * 1024 * 1024;

type ImageDetailCarouselProps = {
  videoRef?: React.ForwardedRef<EdgeVideoRef>;
  connect?: ConnectProps;
};
type ImageProps = {
  id: number;
  nsfwLevel: number;
  /** Null when the server withholds the media (a block, to its owner). */
  url: string | null;
  height: number | null;
  width: number | null;
  type: MediaType;
  name: string | null;
  /** `image.get`'s; a GIF keeps its original under `imageDetailOptimizedMain`. */
  mimeType?: string | null;
  metadata?: MixedObject | ImageMetadata | VideoMetadata | null;
  eventDecoration?: WornDecoration;
  user?: { id: number; username?: string | null };
  ingestion?: string | null;
  /** `image.get`'s: the owner loads this blocked image from the owner retracted-media route. */
  ownerRetractedMedia?: boolean;
};
type CarouselItem =
  | { type: 'image'; key: string; image: ImageProps }
  | { type: 'text'; key: string; text: DetailText };

type Props<T> = Parameters<typeof useCarouselNavigation<T>>[0];
type State = ReturnType<typeof useCarouselNavigation<ImageProps>>;
const ImageDetailCarouselContext = createContext<State | null>(null);

function useImageDetailCarouselContext() {
  const context = useContext(ImageDetailCarouselContext);
  if (!context) throw new Error('missing ImageDetailCarouselContext in tree');
  return context;
}

export function ImageDetailCarouselProvider<T extends ImageProps>({
  children,
  ...args
}: Props<T> & { children: React.ReactNode }) {
  const state = useCarouselNavigation(args);

  return (
    <ImageDetailCarouselContext.Provider value={state}>
      {children}
    </ImageDetailCarouselContext.Provider>
  );
}

// VIDEO is here so arrow keys still seek a focused player with native controls
const IGNORED_HOTKEY_TAGS = ['INPUT', 'TEXTAREA', 'SELECT', 'VIDEO'];

export function shouldHandleHotkey(event: KeyboardEvent, carouselRoot: HTMLElement | null) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
    return false;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return true;
  if (target.isContentEditable) return false;
  if (IGNORED_HOTKEY_TAGS.includes(target.tagName)) return false;
  if (target.closest('[role="menu"],[role="listbox"]')) return false;
  // An element that uses the arrows itself (a sticker being nudged into place).
  if (target.closest('[data-arrow-keys]')) return false;
  // A dialog stacked on top of the detail view (report, add-to-collection) owns
  // its own arrow handling. The detail view's own modal shell is also a dialog,
  // but it contains the carousel, which is what tells the two apart.
  const dialog = target.closest('[role="dialog"]');
  return !dialog || (!!carouselRoot && dialog.contains(carouselRoot));
}

// Comfortably longer than embla's scroll animation (duration 25), so it only
// ever fires for a 'settle' that was genuinely dropped.
export const SETTLE_FALLBACK_MS = 800;

export function ImageDetailCarousel({
  images: imageSlides,
  items,
  textUserId,
  videoRef,
  connect,
  index,
  canNavigate,
  navigate,
  next,
  previous,
  onSettle,
  loop = true,
  seamlessLoopVideos = false,
}: ImageDetailCarouselProps & {
  images: ImageProps[];
  /** Slides with text items among the images; `index` points into these when given. */
  items?: CarouselItem[];
  /** The text items' author, so their own unrated text is not blurred for them. */
  textUserId?: number;
  index: number;
  navigate?: (index: number) => void;
  next: () => void;
  previous: () => void;
  onSettle?: (index: number) => void;
  canNavigate: boolean;
  /** Read once at mount, like every other embla option here; remount to change it. */
  loop?: boolean;
  /** Videos loop through the seamless player when its flag is on: the image detail view only. */
  seamlessLoopVideos?: boolean;
}) {
  const [embla, setEmbla] = useState<EmblaCarouselType | null>(null);
  const slideCount = (items ?? imageSlides).length;
  const emblaRef = useRef<EmblaCarouselType | null>(null);

  const features = useFeatureFlags();
  const activeSlide = items ? items[index] : imageSlides[index] && asImageItem(imageSlides[index]);
  const activeIsVideo = activeSlide?.type === 'image' && activeSlide.image.type === 'video';
  const playerOn = seamlessLoopVideos && !!features.seamlessVideoLoop;
  useEffect(() => {
    if (!playerOn || !activeIsVideo) return;
    // EdgeVideo loads the player itself only once it decides to use it.
    void Promise.all([
      import('~/components/EdgeMedia/seamless-loop/SeamlessLoopVideo'),
      loadMediabunny(),
    ]).catch(() => undefined);
  }, [playerOn, activeIsVideo]);
  // A task later, so the slides unmounting with the view have released their files first.
  useEffect(() => () => void setTimeout(releaseIdleReaders, 0), []);

  // Embla owns the slide animation, but `index` is the source of truth. Feeding
  // it back in as `startIndex` would reInit the engine on every navigation,
  // which tears down the pointer handlers mid-swipe.
  //
  // Keep every other option static too: embla's `reActivate` merges the options
  // it is handed OVER the index it just preserved, so a changing option would
  // snap the carousel back to whichever image was open at mount.
  const startIndexRef = useRef(index);

  const navigationRef = useRef({ next, previous, canNavigate });
  navigationRef.current = { next, previous, canNavigate };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const { next, previous, canNavigate } = navigationRef.current;
      if (!canNavigate || !shouldHandleHotkey(event, emblaRef.current?.rootNode() ?? null)) return;
      event.preventDefault();
      if (event.key === 'ArrowLeft') previous();
      else next();
    };

    // capture phase so the keypress reaches us regardless of what currently has
    // focus (reaction buttons, controls) or what stops propagation on the way up
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, []);

  // `scrollTo` emits 'select' synchronously, which would echo straight back into
  // `navigate` and run the whole onChange side-effect chain a second time.
  const syncingRef = useRef(false);
  // Embla announces its slide on every reInit too (a slide added or removed, a resize), and a
  // reInit keeps the slide it had. Writing that back is not a move: it lands after any index the
  // parent has set but not yet rendered (a cold `?text=` load names the text from an effect, in
  // the commit after the slide arrived) and undoes it. Only a slide that changed is passed on.
  const announcedRef = useRef(index);
  const handleSlideChange = (slideIndex: number) => {
    const moved = slideIndex !== announcedRef.current;
    announcedRef.current = slideIndex;
    if (moved && !syncingRef.current) navigate?.(slideIndex);
  };

  const followIndex = (api: EmblaCarouselType) => {
    syncingRef.current = true;
    // A slide added in the same commit as the index that names it is not embla's yet: scrolling
    // there would miss it, so reInit embla onto it instead.
    if (index >= api.slideNodes().length && index < slideCount) api.reInit({ startIndex: index });
    else if (api.selectedScrollSnap() !== index) api.scrollTo(index);
    syncingRef.current = false;
  };

  // The provider announces embla's start slide right after handing it over, so an index that moved
  // after mount (a cached branch) has to be followed first, or that announcement writes the old one back.
  const handleSetEmbla = (api: EmblaCarouselType) => {
    emblaRef.current = api;
    followIndex(api);
    setEmbla(api);
  };

  useEffect(() => {
    if (embla) followIndex(embla);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- not on every render
  }, [embla, index, slideCount]);

  // The URL replace and the incoming neighbor's full-size decode hang off the
  // settled index rather than the live one — landing either mid-transform is
  // what makes the swipe stutter on mobile. Embla emits 'settle' once the
  // animation is done AND the finger is up.
  const [settledIndex, setSettledIndex] = useState(index);
  // The hat is drawn in a layer outside embla's clipping viewport, and follows its slide from there.
  const [hatLayer, setHatLayer] = useState<HTMLDivElement | null>(null);
  const onSettleRef = useRef(onSettle);
  onSettleRef.current = onSettle;
  // The slide the last commit settled on, seeded like `settledIndex`.
  const committedRef = useRef(index);

  useEffect(() => {
    if (!embla) return;
    let fallback: ReturnType<typeof setTimeout> | undefined;

    const commit = () => {
      if (fallback) {
        clearTimeout(fallback);
        fallback = undefined;
      }
      const current = embla.selectedScrollSnap();
      committedRef.current = current;
      setSettledIndex(current);
      onSettleRef.current?.(current);
    };

    // A reInit keeps embla's slide, so one that left it where the last commit did owes no settle.
    // Committing it anyway would announce the slide being left as the one landed on: the URL
    // would move back to it while the carousel goes on to the index the parent just set.
    const commitIfMoved = () => {
      if (embla.selectedScrollSnap() !== committedRef.current) commit();
    };

    // 'settle' only fires from the animation loop, so anything that destroys the
    // engine mid-flight swallows it — including `loadMore` appending slides,
    // which trips embla's own container MutationObserver into a reInit. Without
    // a fallback the URL would just silently stop tracking the visible image.
    const armFallback = () => {
      if (fallback) clearTimeout(fallback);
      fallback = setTimeout(commit, SETTLE_FALLBACK_MS);
    };

    embla.on('settle', commit).on('reInit', commitIfMoved).on('select', armFallback);
    return () => {
      if (fallback) clearTimeout(fallback);
      embla.off('settle', commit).off('reInit', commitIfMoved).off('select', armFallback);
    };
  }, [embla]);

  const ref = useResizeObserver<HTMLDivElement>(() => {
    embla?.reInit();
  });
  useVideoControlStrip(ref, slideCount > 0);

  if (!slideCount) return null;

  return (
    <div ref={ref} className="relative flex min-h-0 flex-1 items-stretch justify-stretch">
      <Embla
        withControls={canNavigate}
        // min-w-0 here and on each slide: a slide's content (a text slide's words, a song stage)
        // must not widen the carousel or the slide past the stage.
        className="min-w-0 flex-1"
        onSlideChange={handleSlideChange}
        setEmbla={handleSetEmbla}
        startIndex={startIndexRef.current}
        loop={loop}
        watchDrag={canNavigate && watchTouchDrag}
        withKeyboardEvents={false}
      >
        {/* pan-y keeps vertical page scrolling native while horizontal drags go to embla */}
        <Embla.Viewport className="h-full touch-pan-y">
          <Embla.Container className="flex h-full">
            {(items ?? imageSlides.map(asImageItem)).map((item, i) => (
              <Embla.Slide
                key={item.type === 'image' ? item.image.id : item.key}
                index={i}
                className="min-w-0 flex-[0_0_100%]"
              >
                {/* function child opts out of Embla's own in-view gating — adjacency
                    is the gate here, so a neighbor is painted before the drag reveals it.
                    Neighbors key off the settled index so a new full-size decode never
                    starts mid-swipe. While a settle is outstanding the next slide along
                    isn't mounted yet, so a drag started in that window reveals it late;
                    the fallback timer above bounds how long that can last. */}
                {() =>
                  (i === index || isAdjacent(i, settledIndex, slideCount, loop)) &&
                  (item.type === 'text' ? (
                    <TextSlide text={item.text} userId={textUserId} {...connect} />
                  ) : (
                    <ImageContent
                      image={item.image}
                      active={index === i}
                      hatLayer={hatLayer}
                      embla={embla}
                      seamlessLoopVideo={playerOn}
                      {...connect}
                      videoRef={index === i ? videoRef : undefined}
                    />
                  ))
                }
              </Embla.Slide>
            ))}
          </Embla.Container>
        </Embla.Viewport>
      </Embla>
      {/* Not clipped like the viewport, so a hat can hang past the picture's corner. */}
      <div ref={setHatLayer} className="pointer-events-none absolute inset-0 isolate" />
    </div>
  );
}

function asImageItem(image: ImageProps): CarouselItem {
  return { type: 'image', key: `img:${image.id}`, image };
}

function ImageContent({
  image,
  videoRef,
  active = true,
  hatLayer,
  embla,
  seamlessLoopVideo,
  ...connect
}: {
  image: ImageProps;
  active?: boolean;
  hatLayer: HTMLElement | null;
  embla: EmblaCarouselType | null;
  seamlessLoopVideo: boolean;
} & ConnectProps &
  ImageDetailCarouselProps) {
  const showEventCosmetics = useShowEventCosmetics();
  const [defaultMuted, setDefaultMuted] = useLocalStorage({
    getInitialValueInEffect: false,
    key: 'detailView_defaultMuted',
    defaultValue: true,
  });
  const features = useFeatureFlags();
  // Optional: the carousel also renders without a session provider.
  const session = useOptionalCivitaiSessionContext();
  const {
    src: retractedSrc,
    onCdnError,
    mediaRef,
  } = useRetractedMedia(
    image,
    features.modRetractedMedia && session?.type === 'authed' ? session : null
  );

  const imageHeight = image?.height ?? 1200;
  const imageWidth = image?.width ?? 1200;

  const { setRef, height, width } = useAspectRatioFit({
    height: imageHeight,
    width: imageWidth,
  });

  const isVideo = image?.type === 'video';

  // dragstart carries no pointerType, and android chrome fires it for a long-press
  // drag — leaving that one to embla keeps the touch swipe as `watchTouchDrag` has it
  const pointerType = useRef('mouse');
  const timelineOpen = useStickerTimelineOpen(image.id);
  // Placing a sticker and its timeline drive a `<video>`, so the player steps aside for them.
  const isPlacing = useStickerPlacementDraftStore((state) => state.targetImageId === image.id);
  const videoMetadata = isVideo ? (image.metadata as VideoMetadata | null | undefined) : undefined;
  const fileSize = videoMetadata?.size;
  const seamlessLoop =
    seamlessLoopVideo &&
    isVideo &&
    !features.nativeVideoControls &&
    !isPlacing &&
    !timelineOpen &&
    !!image.url &&
    !isEdgeUrlPassthrough(image.url) &&
    !videoMetadata?.youtubeVideoId &&
    !videoMetadata?.vimeoVideoId &&
    typeof fileSize === 'number' &&
    fileSize > 0 &&
    fileSize <= SEAMLESS_LOOP_MAX_BYTES
      ? {
          size: fileSize,
          download: (
            <DownloadImage src={image.url} type={image.type} name={image.name}>
              {({ onClick, isLoading }) => (
                <LegacyActionIcon
                  onClick={onClick}
                  loading={isLoading}
                  className={SEAMLESS_BAR_BUTTON_CLASS}
                  variant="light"
                  size="md"
                  radius="xl"
                  aria-label="Download"
                >
                  <IconDownload size={16} />
                </LegacyActionIcon>
              )}
            </DownloadImage>
          ),
        }
      : undefined;

  const handleDragStart = (event: React.DragEvent) => {
    if (pointerType.current !== 'mouse') return;
    const media = event.target;
    if (!(media instanceof HTMLImageElement) && !(media instanceof HTMLVideoElement)) return;
    allowNativeDragStart(event);
    setMediaDragData(event.dataTransfer, {
      url: media.currentSrc || media.src,
      mediaId: image.id,
      type: isVideo ? 'video' : 'image',
    });
  };

  // A song withheld from its owner has no url: it shows as withheld media below.
  const song =
    image.type === 'audio' && image.user && image.url
      ? { ...image, user: image.user, url: image.url }
      : null;
  if (song)
    return (
      <ImageGuardContent image={image} explainLabel={guardLabelFor('audio')} {...connect}>
        {(safe) => <SongDetailStage image={song} revealed={safe} />}
      </ImageGuardContent>
    );

  return (
    <ImageGuardContent image={image} {...connect}>
      {(safe) => (
        <div
          ref={setRef}
          onPointerDownCapture={(event) => (pointerType.current = event.pointerType)}
          onDragStartCapture={handleDragStart}
          className="relative flex size-full items-center justify-center"
          // The sticker timeline floats in the room this leaves, so it never covers the video.
          style={timelineOpen ? { paddingBottom: STICKER_TIMELINE_SPACE } : undefined}
        >
          {!safe ? (
            <div
              className="relative flex max-h-full max-w-full flex-1"
              style={{
                maxHeight: height > 0 ? height : undefined,
                maxWidth: width > 0 ? width : undefined,
                aspectRatio: width > 0 ? `${width}/${height}` : undefined,
              }}
            >
              <MediaHash {...image} />
            </div>
          ) : retractedSrc ? (
            <RetractedMedia
              src={retractedSrc}
              type={image.type}
              alt={image.name ?? undefined}
              className="max-h-full w-auto max-w-full"
              controls={active}
            />
          ) : !image.url ? (
            <WithheldMedia />
          ) : (
            <EdgeMedia
              // The props that shape the request (`src`, `name`, `type`, `anim`, `original`; under
              // `imageDetailOptimizedMain` also the variant's `width`, its `w` `srcSet`, the `sizes`
              // and `style` that keep the layout), shared with the shell's preload of this image (see
              // `image-detail-main-media`) so the two cannot ask for different URLs.
              {...imageDetailMediaProps(
                { ...image, url: image.url },
                { optimized: !!features.imageDetailOptimizedMain }
              )}
              alt={image.name ?? undefined}
              imageId={image.id}
              className="max-h-full w-auto max-w-full"
              wrapperProps={{
                className: 'flex items-center justify-center max-h-full w-auto max-w-full',
                style: {
                  aspectRatio: (image?.width ?? 0) / (image?.height ?? 0),
                },
              }}
              // No `width` of our own: EdgeImage turns one into an inline `maxWidth` that beats
              // `max-w-full`, and the aspect-ratio wrapper then clips the image's height. A `width`
              // would also change the URL, which `imageDetailMediaProps` owns (its variant `width`
              // comes with the `style` that cancels that `maxWidth`).
              html5Controls={
                active &&
                !timelineOpen &&
                (features.nativeVideoControls || shouldDisplayHtmlControls(image))
              }
              muted={defaultMuted}
              onMutedChange={(isMuted) => {
                setDefaultMuted(isMuted);
              }}
              videoRef={videoRef}
              youtubeVideoId={
                image.type === 'video' && image.metadata
                  ? (image.metadata as VideoMetadata)?.youtubeVideoId
                  : undefined
              }
              vimeoVideoId={
                image.type === 'video' && image.metadata
                  ? (image.metadata as VideoMetadata)?.vimeoVideoId
                  : undefined
              }
              controls={active && !timelineOpen}
              onError={onCdnError}
              mediaRef={mediaRef}
              videoProps={{
                onError: onCdnError,
                autoPlay: active,
                // A slide mid-transition is still in view, which the player's own in-view check
                // reads as a reason to play. The sticker timeline owns play and pause: dropping
                // the controls for it would otherwise re-run the player's autoplay.
                standby: !active || timelineOpen,
                seamlessLoop,
              }}
            />
          )}
          <DrawnMediaHat
            imageId={image.id}
            decoration={image.eventDecoration}
            layer={hatLayer}
            embla={embla}
          />
          {safe && (
            <DetailStickerOverlay
              ownerId={image.user?.id}
              imageId={image.id}
              wearsHat={showEventCosmetics && !!image.eventDecoration}
              isVideo={image.type === 'video'}
            />
          )}
          {safe && active && takesHats(image) && <HatTurfDetailLayer imageId={image.id} />}
        </div>
      )}
    </ImageGuardContent>
  );
}

type StickerOverlayProps = ComponentProps<typeof ImageStickerOverlay>;

// Only the official account's images can be line trees, so no other image pays for the lookup.
function DetailStickerOverlay({ ownerId, ...props }: StickerOverlayProps & { ownerId?: number }) {
  return isLineTreeOwner(ownerId) ? (
    <LineTreeStickerOverlay {...props} />
  ) : (
    <ImageStickerOverlay {...props} />
  );
}

function LineTreeStickerOverlay(props: StickerOverlayProps) {
  const shipped = useIsShippedLineTree(props.imageId);
  return <ImageStickerOverlay {...props} alwaysShow={shipped} />;
}

export function ImageDetailCarouselIndicators() {
  const { indicators, index, navigate } = useImageDetailCarouselContext();

  if (!indicators) return null;

  return (
    <div className="flex justify-center gap-1">
      {new Array(indicators).map((_, i) => (
        <UnstyledButton
          key={i}
          data-active={i === index || undefined}
          aria-hidden
          tabIndex={-1}
          onClick={() => navigate(i)}
          className={`h-1 max-w-6 flex-1 rounded border border-solid border-gray-4 bg-white shadow-2xl
    ${i !== index ? 'dark:opacity-50' : 'bg-blue-6 dark:bg-white'}`}
        />
      ))}
    </div>
  );
}
