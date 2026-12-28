import type { CSSProperties } from 'react';
import type { StickerAnchor } from '~/shared/utils/sticker-anchor';
import type { StickerTrackFrame, StickerTrackPose } from '~/shared/utils/sticker-track';

type Pose = Omit<StickerTrackPose, 'show' | 'opacity'>;

// The anchor reaches the transform through custom properties on the element, so a track's
// keyframes, which carry only the pose, pin the same point as the still sticker does.
const ANCHOR_X = 'var(--sticker-anchor-x, 0%)';
const ANCHOR_Y = 'var(--sticker-anchor-y, 0%)';

/** Puts the artwork's `anchor` point at the pose's x/y, rotating about it. */
export const stickerAnchorTranslate = `translate(calc(-50% - ${ANCHOR_X}), calc(-50% - ${ANCHOR_Y}))`;
export const stickerAnchorOrigin = `calc(50% + ${ANCHOR_X}) calc(50% + ${ANCHOR_Y})`;

/**
 * The anchor as drawn. `flip` mirrors the artwork alone (`stickerArtworkStyle`), not the posed box
 * the anchor is measured on, so a flipped sticker's hanger is on the other side.
 */
export const stickerPin = (anchor: StickerAnchor | undefined, flip = false): StickerAnchor => ({
  x: (anchor?.x ?? 0) * (flip ? -1 : 1),
  y: anchor?.y ?? 0,
});

/** Set on the posed element (or an ancestor) to pin the sticker by its anchor. */
export const stickerAnchorVars = (
  anchor: StickerAnchor | undefined,
  flip = false
): CSSProperties => {
  if (!anchor) return {};
  const pin = stickerPin(anchor, flip);
  return {
    '--sticker-anchor-x': `${pin.x * 100}%`,
    '--sticker-anchor-y': `${pin.y * 100}%`,
  } as CSSProperties;
};

/** Where a placed sticker sits in its media box. Shared so a moving sticker is drawn exactly as a still one. */
export const stickerPoseStyle = ({ x, y, scale, rotation }: Pose) => ({
  left: `${x * 100}%`,
  top: `${y * 100}%`,
  width: `${scale * 100}%`,
  transform: `${stickerAnchorTranslate} rotate(${rotation}deg)`,
  transformOrigin: stickerAnchorOrigin,
});

/**
 * A track's frames as keyframes for `Element.animate`. Opacity goes in `filter`, not `opacity`:
 * the reveal holds and fades a sticker with `opacity`, and an animation of the same property
 * would override it rather than multiply.
 */
export const stickerTrackKeyframes = (frames: StickerTrackFrame[]): Keyframe[] =>
  frames.map(({ offset, easing, opacity, ...pose }) => ({
    offset,
    easing,
    ...stickerPoseStyle(pose),
    filter: `opacity(${opacity})`,
  }));
