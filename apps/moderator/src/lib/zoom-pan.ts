/** The zoom bounds of `ZoomPan`: fit (1) up to 8x. */
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;
/** The zoom a click on a fitted image jumps to. */
export const CLICK_ZOOM = 2.5;

export type View = { scale: number; x: number; y: number };

export const FIT: View = { scale: 1, x: 0, y: 0 };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * The view after zooming by `factor` around a point (relative to the frame's centre), keeping that point
 * under the pointer. Back at fit, the pan resets, so a zoomed-out image is never left off-centre.
 */
export function zoomAt(view: View, factor: number, px: number, py: number): View {
  const scale = clamp(view.scale * factor, MIN_ZOOM, MAX_ZOOM);
  if (scale === MIN_ZOOM) return FIT;
  const k = scale / view.scale;
  return { scale, x: px - (px - view.x) * k, y: py - (py - view.y) * k };
}

/** The view after a drag, unchanged at fit: there is nothing to pan to. */
export const panBy = (view: View, dx: number, dy: number): View =>
  view.scale === MIN_ZOOM ? view : { ...view, x: view.x + dx, y: view.y + dy };
