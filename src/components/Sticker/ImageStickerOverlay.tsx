import { useEffect, useMemo, useState } from 'react';
import { MEDIA_OVERLAY_ATTR, useDrawnMediaBox } from '~/components/EdgeMedia/useDrawnMediaBox';
import { DraftStickerLayer } from '~/components/Sticker/DraftStickerLayer';
import { EVENT_HAT_CORNERS } from '~/components/Sticker/peek-toggle-corner';
import { StickerPlacementOverlay } from '~/components/Sticker/StickerPlacementOverlay';
import { useStickerPlacements } from '~/components/Sticker/placement.util';
import { useStickerTreatment } from '~/components/Sticker/treatments/useStickerTreatment';
import { useTrackPlayback } from '~/components/Sticker/useTrackPlayback';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { StickerMotionEditor } from '~/components/Sticker/StickerMotionEditor';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import { stickersRevealed, useStickerRevealStore } from '~/store/sticker-reveal.store';
import { useStickerHistoryStep } from '~/store/sticker-history.store';

/**
 * How much of the slide has to be on screen before its stickers start arriving.
 *
 * Most of it, not a sliver: the reveal is worth watching from the moment the
 * slide is the thing you are looking at, and starting it mid-transition spends
 * it on a strip of image sliding past.
 */
const ARM_AT = 0.6;

/** Armed after the observer reports `ratio` on screen; with `revealOnce`, leaving never disarms. */
export function nextArmed(armed: boolean, ratio: number, revealOnce: boolean) {
  if (ratio >= ARM_AT) return true;
  if (ratio === 0 && !revealOnce) return false;
  return armed;
}

/**
 * The overlay for one image: placed stickers, and the one being positioned.
 *
 * Sized to the rendered media box rather than to its container (useDrawnMediaBox):
 * the box *is* the coordinate system, so it is what the draft store measures drags
 * against and what every stored fraction means.
 */
export function ImageStickerOverlay({
  imageId,
  wearsHat = false,
  isVideo = false,
  alwaysShow = false,
  revealOnce = false,
}: {
  imageId: number;
  /** The image wears an event hat, which the owner's peek toggle must not sit under. */
  wearsHat?: boolean;
  /** A video draws its own controls along the bottom edge. */
  isVideo?: boolean;
  /** Draw the placements whatever the viewer's reveal toggle says: the stickers are the subject. */
  alwaysShow?: boolean;
  /**
   * Play the reveal the first time the image comes on screen, and never again
   * while it stays mounted. For a page the viewer scrolls up and down, where a
   * reveal on every return reads as the stickers fading out and back.
   */
  revealOnce?: boolean;
}) {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const treatment = useStickerTreatment();
  const revealed = useStickerRevealStore(stickersRevealed);
  const targetImageId = useStickerPlacementDraftStore((state) => state.targetImageId);
  const setSurface = useStickerPlacementDraftStore((state) => state.setSurface);

  const historyStep = useStickerHistoryStep(imageId);

  const isPlacing = targetImageId === imageId;
  // State rather than a ref: the surface mounts only once the media has been
  // measured, so the node arrives on a later render than the first, and an effect
  // reading a ref would observe `null` and never look again.
  const [surfaceEl, setSurfaceEl] = useState<HTMLDivElement | null>(null);

  // Registered while this image is the placement target, and cleared on the way
  // out: a stale surface would have the next drag measured against a box that is
  // no longer on screen. Off the element state, not the ref: the surface mounts
  // only once the media has been measured, which is after the render that set
  // `isPlacing`.
  useEffect(() => {
    if (!isPlacing || !surfaceEl) return;
    setSurface(surfaceEl);
    return () => setSurface(null);
  }, [isPlacing, surfaceEl, setSurface]);

  // Mounting is not the same event as being looked at: the carousel keeps the
  // slide either side mounted, so an overlay that armed on mount would play its
  // whole reveal off-screen and be settled before anyone swiped to it. Arming on
  // intersection — and disarming when the slide leaves — is what makes "every
  // time they become visible" true for arriving at a slide, going next, and
  // coming back.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!surfaceEl || (revealOnce && armed)) return;

    // No observer means no way to tell arrival from mounting, and the stickers
    // are held at zero opacity until armed — so the failure has to be "reveal
    // immediately", never "stay hidden".
    if (typeof IntersectionObserver === 'undefined') {
      setArmed(true);
      return;
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        // Two thresholds rather than one, and it keeps observing after the
        // first: leaving the screen disarms, so coming back reveals again.
        // Without that, arriving at a slide a second time showed the stickers
        // already settled — the carousel keeps the slide either side mounted,
        // so stepping right and back again never remounts anything, and a
        // one-shot arm has nothing left to play.
        setArmed((current) => nextArmed(current, entry.intersectionRatio, revealOnce));
      },
      // The gap between the two is deliberate. Arming at a sliver meant the
      // reveal ran while the slide was still sliding in — and a drag nudged a
      // few percent and released armed a neighbour that then played its whole
      // reveal off-screen. Disarming only at nothing-visible stops the pair
      // flickering while a drag hovers around the boundary.
      { threshold: [0, ARM_AT] }
    );
    observer.observe(surfaceEl);
    return () => observer.disconnect();
  }, [surfaceEl, revealOnce, armed]);

  const imageIds = useMemo(() => [imageId], [imageId]);
  // Signed-in viewers always fetch, because a pending placement is something
  // they either paid for or have been asked to answer. Gating this on `revealed`
  // meant arriving at an image that looked untouched, with no control on the
  // page that would have shown them the thing they came for — the count chip
  // needs the total before it can offer to reveal anything.
  const { byImage } = useStickerPlacements(
    imageIds,
    revealed || isPlacing || alwaysShow || !!currentUser
  );

  const all = byImage.get(imageId) ?? [];
  // Off means off, pending included. The owner still finds a pending placement
  // because the count chip counts it and toggles reveal — the fetch above stays
  // ungated so that total is right, which is the part the notification path
  // actually depends on.
  // Also shown with the reveal off: while placing, with `alwaysShow`, and during a
  // replay (stepping through the history with the reveal off would drive a panel
  // against a blank image, and the person stepping has already asked for it).
  const placements = revealed || isPlacing || alwaysShow || historyStep != null ? all : [];

  const active = placements.length > 0 || isPlacing;

  const { hostRef, box, media } = useDrawnMediaBox(active);
  // `tagName`, not `instanceof`: this renders on the server, which has no HTMLVideoElement.
  const video =
    features.stickerVideoTracks && media?.tagName === 'VIDEO' ? (media as HTMLVideoElement) : null;
  const { hiddenIds, bindPose } = useTrackPlayback(imageId, video);

  if (!active) return null;

  return (
    <div
      ref={hostRef}
      {...{ [MEDIA_OVERLAY_ATTR]: '' }}
      className="pointer-events-none absolute inset-0"
    >
      {box && (
        <div ref={setSurfaceEl} className="pointer-events-none absolute isolate" style={box}>
          {placements.length > 0 && (
            <StickerPlacementOverlay
              placements={placements}
              viewerId={currentUser?.id}
              treatment={treatment}
              takenCorners={wearsHat ? EVENT_HAT_CORNERS : undefined}
              isVideo={isVideo}
              // Every time they arrive on screen (Justin, 2026-08-12) — hence
              // `armed`, which tracks intersection rather than mount, because the
              // carousel mounts a slide long before anyone looks at it and keeps it
              // mounted long after.
              //
              // `stagger` is what this surface does and never changes while it is
              // mounted; `armed` is whether it has been seen. Held apart because
              // collapsing them paints an un-staggered frame before the reveal can
              // start, which reads as a blink. For the same reason this is not
              // `!isPlacing`: flipping it off and back on as a placement session
              // starts and ends re-adds the animation to stickers already on screen
              // and replays the whole reveal under the sticker being dragged.
              stagger
              armed={armed}
              // The sequence is what has to stop while a placement is in progress,
              // not the reveal itself — three seconds of stickers arriving one by
              // one under the sticker being positioned is movement where the
              // surface has to hold still, and reveal is off by default, so
              // pressing the plus is often what mounts this in the first place.
              paced={!isPlacing}
              step={historyStep}
              // A replay shows every sticker it steps through, whatever the video's time.
              hiddenIds={historyStep == null ? hiddenIds : undefined}
              bindPose={bindPose}
            />
          )}
          {isPlacing && <DraftStickerLayer />}
        </div>
      )}
      {isPlacing && video && (
        <StickerMotionEditor video={video} autoTrack={features.stickerAutoTrack} />
      )}
    </div>
  );
}
