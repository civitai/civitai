import { useCallback, useEffect, useRef } from 'react';
import { create } from 'zustand';
import { useScrollAreaRef } from '~/components/ScrollArea/ScrollAreaContext';

const useDockStore = create<{ docked: boolean }>(() => ({ docked: false }));

/** True once the page's inline feed controls have scrolled above the scroller's top edge. */
export const useFeedControlsDocked = () => useDockStore((state) => state.docked);

/**
 * Wraps a landing page's inline feed controls (sort, filters). While they are scrolled past, the
 * sub-nav shows its own copy (`SubNav2`'s `dockFilters`); scrolling back up hands them back.
 */
export function FeedControlsAnchor({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const frame = useRef<number>();

  // Measured on scroll rather than with an IntersectionObserver: one only fires on crossing the
  // viewport, so a jump from below it to above it (a fling, a restored scroll) would never dock.
  const measure = useCallback((scroller: HTMLElement) => {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const node = ref.current;
      if (!node) return;
      const docked = node.getBoundingClientRect().bottom <= scroller.getBoundingClientRect().top;
      if (useDockStore.getState().docked !== docked) useDockStore.setState({ docked });
    });
  }, []);
  const scrollArea = useScrollAreaRef({ onScroll: measure });

  useEffect(() => {
    if (scrollArea?.current) measure(scrollArea.current);
    return () => {
      if (frame.current) cancelAnimationFrame(frame.current);
      useDockStore.setState({ docked: false });
    };
  }, [scrollArea, measure]);

  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}
