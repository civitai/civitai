import { useCallback, useEffect, useRef } from 'react';
import { create } from 'zustand';
import { useScrollAreaRef } from '~/components/ScrollArea/ScrollAreaContext';
import { useSubnavBottom } from '~/hooks/useSubnavBottom';

const useDockStore = create<{ docked: boolean }>(() => ({ docked: false }));

/** True once the page's inline feed controls are at least half under the sub-nav, or above the scroller when it is hidden. */
export const useFeedControlsDocked = () => useDockStore((state) => state.docked);

/** Wraps a landing page's inline feed controls. While scrolled past, the sub-nav shows its own copy (`SubNav2`'s `dockFilters`). */
export function FeedControlsAnchor({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const frame = useRef<number>();
  // Dock under the sub-nav's bottom edge, not the scroller top: the sub-nav covers the inline
  // controls before they leave the scroller, so they would show nowhere.
  const subnavBottom = useSubnavBottom();
  const subnavBottomRef = useRef(subnavBottom);
  subnavBottomRef.current = subnavBottom;

  // Measured on scroll rather than with an IntersectionObserver: one only fires on crossing the
  // viewport, so a jump from below it to above it (a fling, a restored scroll) would never dock.
  const measure = useCallback((scroller: HTMLElement) => {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const node = ref.current;
      if (!node) return;
      const covered = scroller.getBoundingClientRect().top + subnavBottomRef.current;
      // Half covered docks: the wrapper's edge can sit a pixel or two past the controls' own.
      const { top, height } = node.getBoundingClientRect();
      const docked = top + height / 2 <= covered;
      if (useDockStore.getState().docked !== docked) useDockStore.setState({ docked });
    });
  }, []);
  const scrollArea = useScrollAreaRef({ onScroll: measure });

  useEffect(() => {
    if (scrollArea?.current) measure(scrollArea.current);
  }, [scrollArea, measure, subnavBottom]);

  useEffect(() => {
    return () => {
      if (frame.current) cancelAnimationFrame(frame.current);
      useDockStore.setState({ docked: false });
    };
  }, []);

  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}
