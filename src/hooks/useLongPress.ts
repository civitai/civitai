import type { PointerEvent } from 'react';
import { useEffect, useRef } from 'react';

/** How long a touch must be held, without moving, to fire. */
const LONG_PRESS_MS = 450;
/** How far a held touch may drift (px) and still count as a press rather than a scroll. */
const LONG_PRESS_SLOP_PX = 10;
/**
 * How long after a fired long-press's release its click is still swallowed. Long enough for the
 * browser's synthetic click to arrive; after that a click or Enter on the element goes through.
 */
const LONG_PRESS_CLICK_WINDOW_MS = 600;

/**
 * Long-press on touch (or pen): calls `onLongPress` after `LONG_PRESS_MS` held still, and
 * swallows the click the release would otherwise deliver. Moving further than the slop (a
 * scroll) cancels it. A mouse never long-presses; it right-clicks.
 *
 * Spread `handlers` on the pressable element. Call `reset` when whatever the press opened
 * closes, so the element's next click or Enter goes through.
 */
export function useLongPress(onLongPress: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const clearFired = useRef<ReturnType<typeof setTimeout> | null>(null);

  function cancel() {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    origin.current = null;
  }
  /** Stop swallowing clicks: the next click or Enter on the element goes through. */
  function reset() {
    if (clearFired.current) clearTimeout(clearFired.current);
    clearFired.current = null;
    fired.current = false;
  }
  /** The touch sequence of a fired press ended: swallow only the click it produces. */
  function endSequence() {
    cancel();
    if (fired.current && !clearFired.current) {
      clearFired.current = setTimeout(reset, LONG_PRESS_CLICK_WINDOW_MS);
    }
  }
  useEffect(
    () => () => {
      cancel();
      reset();
    },
    []
  );

  const handlers = {
    onPointerDown(e: PointerEvent) {
      reset();
      if (e.pointerType === 'mouse' || e.button !== 0) return;
      // React bubbles events from a portal (e.g. a menu the press opened) through this
      // element: a slow tap inside the portal is not a long-press on the element.
      if (!(e.currentTarget as Node).contains(e.target as Node)) return;
      cancel();
      origin.current = { x: e.clientX, y: e.clientY };
      timer.current = setTimeout(() => {
        timer.current = null;
        fired.current = true;
        onLongPress();
      }, LONG_PRESS_MS);
    },
    onPointerMove(e: PointerEvent) {
      const o = origin.current;
      if (!o) return;
      if (Math.hypot(e.clientX - o.x, e.clientY - o.y) > LONG_PRESS_SLOP_PX) cancel();
    },
    onPointerUp: endSequence,
    onPointerCancel: endSequence,
    /** A release after the press fired: no click, so no launch and no compat mouse events. */
    onTouchEnd(e: { preventDefault: () => void }) {
      if (fired.current) e.preventDefault();
    },
    /** Fallback for browsers that still deliver the click after touchend preventDefault. */
    onClickCapture(e: { preventDefault: () => void; stopPropagation: () => void }) {
      if (!fired.current) return;
      reset();
      e.preventDefault();
      e.stopPropagation();
    },
  };
  return { handlers, reset };
}
