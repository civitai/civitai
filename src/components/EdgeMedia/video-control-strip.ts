import { useEffect, type RefObject } from 'react';

/** The bottom of a video decorations leave to its controls. Generous: native bars differ by browser. */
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
 * Keeps `passDecorationsThroughControlStrip` current for the element in `ref`: when it, its
 * contents or any decoration hit area resizes (a sticker's box grows when its image loads), and
 * (rAF-throttled) on pointermove and pointerdown. Touch has no hover, so a tap relies on the
 * observers plus pointerdown; a sticker gliding into the strip on a recorded track is not tracked
 * frame by frame.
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
    const watchHits = () =>
      container.querySelectorAll(`[${DECORATION_HIT_ATTR}]`).forEach((hit) => resize.observe(hit));
    watchHits();
    const mutation = new MutationObserver(() => {
      watchHits();
      run();
    });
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
