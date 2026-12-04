import type { MutableRefObject } from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

/** What makes the chat's message box grow or shrink: typing, dictation, files, a notice above it. */
const CHANGES = ['input', 'click', 'keyup', 'focusin', 'focusout', 'transitionend', 'animationend'];
/** The chat redraws after the event that changed it; measured again once it has. */
const SETTLE_MS = 300;

/**
 * Measures the chat docked at the bottom of the Preview tab (the `.dock` styles): how far down its
 * pane the bar starts (`--assistant-dock-clip`, on the pane), so it is clipped to the bar and the
 * message box under it, and that height (`--assistant-dock-visible`, on the panes' row) for the
 * preview to end above it.
 *
 * The bar is the page's own element at the top of the chat's `composer-top` slot, which the chat lays
 * out right above its message box: measuring it needs nothing from inside the chat. The box moves it
 * as it grows; the chat's events that do that bubble out of it, so the pane re-measures on them.
 */
export function useChatDock(docked: boolean, paneRef: MutableRefObject<HTMLDivElement | null>) {
  const barRef = useRef<HTMLDivElement | null>(null);

  const measure = useCallback(() => {
    const pane = paneRef.current;
    const bar = barRef.current;
    if (!docked) {
      delete pane?.dataset.dockMeasured;
      return;
    }
    if (!pane || !bar || !bar.getClientRects().length) return;
    const p = pane.getBoundingClientRect();
    const b = bar.getBoundingClientRect();
    if (!p.height) return;
    pane.style.setProperty('--assistant-dock-clip', `${Math.max(0, Math.floor(b.top - p.top))}px`);
    pane.parentElement?.style.setProperty(
      '--assistant-dock-visible',
      `${Math.ceil(p.bottom - Math.max(b.top, p.top))}px`
    );
    if (pane.dataset.dockMeasured === undefined) {
      // The first clip lands at once (read back before transitions are on), not as a slide from the
      // stylesheet's fallback; later changes (opening, closing, the box growing) slide.
      void getComputedStyle(pane).clipPath;
      pane.dataset.dockMeasured = '';
    }
  }, [docked, paneRef]);

  useLayoutEffect(measure);

  useEffect(() => {
    const pane = paneRef.current;
    const bar = barRef.current;
    if (!docked || !pane || !bar) return;
    let frame = 0;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
      const timer = setTimeout(() => {
        timers.delete(timer);
        measure();
      }, SETTLE_MS);
      timers.add(timer);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(pane);
    observer.observe(bar);
    if (bar.parentElement) observer.observe(bar.parentElement);
    for (const type of CHANGES) pane.addEventListener(type, schedule);
    window.addEventListener('resize', schedule);
    return () => {
      observer.disconnect();
      for (const type of CHANGES) pane.removeEventListener(type, schedule);
      window.removeEventListener('resize', schedule);
      cancelAnimationFrame(frame);
      timers.forEach(clearTimeout);
    };
  }, [docked, measure, paneRef]);

  return { paneRef, barRef, measure };
}
