import { useEffect, type RefObject } from 'react';

/**
 * Height of the strip along a video's bottom edge that decorations leave to the controls. One
 * generous number: native controls are about 50-60px in Chrome and differ in Safari and on
 * phones, and the custom bar is about 50px with its padding. A wrong guess either way costs
 * little: too small leaves the seek bar half covered, too large only skips a sticker's hover card
 * near the edge.
 */
export const VIDEO_CONTROL_STRIP_PX = 64;

/** Set on the part of a placed decoration that takes the pointer, so the strip can switch it off. */
export const DECORATION_HIT_ATTR = 'data-decoration-hit';

/**
 * Makes every decoration hit area under `container` click-through where it overlaps the bottom
 * strip of a video under `container`, and restores it elsewhere. The decorations stay painted; only
 * the pointer falls through to the video, which neither native controls (browser shadow DOM) nor
 * the custom bar (a different stacking context) can win from a layer above them.
 */
export function passDecorationsThroughControlStrip(container: HTMLElement) {
  const strips = Array.from(container.querySelectorAll('video')).map((video) => {
    const rect = video.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      top: rect.bottom - VIDEO_CONTROL_STRIP_PX,
      bottom: rect.bottom,
    };
  });
  container.querySelectorAll<HTMLElement>(`[${DECORATION_HIT_ATTR}]`).forEach((hit) => {
    const rect = hit.getBoundingClientRect();
    // Both axes: the neighbouring slides' videos stay mounted beside the one on screen.
    const covers = strips.some(
      (strip) =>
        rect.bottom > strip.top &&
        rect.top < strip.bottom &&
        rect.right > strip.left &&
        rect.left < strip.right
    );
    if (covers) hit.style.setProperty('pointer-events', 'none', 'important');
    else hit.style.removeProperty('pointer-events');
  });
}

/**
 * Keeps `passDecorationsThroughControlStrip` current for the element in `ref`: when it or its
 * contents resize or change, and (rAF-throttled) as the pointer moves, which catches a sticker
 * that moved on its own track. Touch has no hover, so the layout passes are what cover a tap.
 */
export function useVideoControlStrip(ref: RefObject<HTMLElement | null>, mounted = true) {
  // `mounted`: false while the caller renders nothing, so the effect re-runs once `ref` is attached.
  useEffect(() => {
    const container = ref.current;
    if (!mounted || !container) return;
    let frame = 0;
    const run = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => passDecorationsThroughControlStrip(container));
    };
    run();
    const resize = new ResizeObserver(run);
    resize.observe(container);
    const mutation = new MutationObserver(run);
    mutation.observe(container, { childList: true, subtree: true });
    container.addEventListener('pointermove', run, { passive: true });
    container.addEventListener('pointerdown', run, { passive: true, capture: true });
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutation.disconnect();
      container.removeEventListener('pointermove', run);
      container.removeEventListener('pointerdown', run, { capture: true });
    };
  }, [ref, mounted]);
}
