import type { RefObject } from 'react';
import { useIsomorphicEffect } from '@mantine/hooks';
import { useRef, useState } from 'react';

// Room the Spoiler's "Show More" control needs below the clamped content.
const CONTROL_HEIGHT = 28;

/**
 * Collapsed height for `target` that ends at the bottom of `reference`, never below `minHeight`.
 * Starts at `minHeight` so the server render and hydration agree, then follows the layout.
 * `enabled: false` (stacked layout) keeps `minHeight`.
 */
export function useClampToElement<T extends HTMLElement>({
  referenceRef,
  enabled,
  minHeight,
}: {
  referenceRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  minHeight: number;
}) {
  const targetRef = useRef<T | null>(null);
  const [height, setHeight] = useState(minHeight);

  useIsomorphicEffect(() => {
    const target = targetRef.current;
    const reference = referenceRef.current;
    if (!enabled || !target || !reference) {
      setHeight(minHeight);
      return;
    }

    // Only the target's top edge and the reference's bottom edge are read, so the clamp never feeds back.
    const measure = () => {
      // The column's own box includes grid gutter padding that differs between the two markups.
      const contentEnd = reference.lastElementChild ?? reference;
      const referenceBottom = contentEnd.getBoundingClientRect().bottom;
      const available = referenceBottom - target.getBoundingClientRect().top - CONTROL_HEIGHT;
      setHeight(Math.max(minHeight, Math.round(available)));
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(reference);
    // Content above the target (the carousel) moves its top edge.
    if (target.parentElement) observer.observe(target.parentElement);
    return () => observer.disconnect();
  }, [referenceRef, enabled, minHeight]);

  return { targetRef, height };
}
