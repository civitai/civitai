import { useVirtualizer } from '@tanstack/react-virtual';
import type { ComponentType, RefObject } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useScrollAreaRef } from '~/components/ScrollArea/ScrollAreaContext';
import { useIsomorphicLayoutEffect } from '~/hooks/useIsomorphicLayoutEffect';
import { useScrollMargin } from '~/hooks/useScrollMargin';

type Props<T> = {
  items: T[];
  render: ComponentType<{ data: T; width: number }>;
  getKey: (item: T) => string | number;
  /** Minimum cell width; columns stretch to fill the row. */
  columnWidth: number;
  maxColumnCount?: number;
  gap?: number;
  /** Only seeds the scrollbar; each row is measured once mounted. */
  estimateRowHeight: number | ((cellWidth: number) => number);
  /** Scroll in a box this tall. Without it the grid scrolls with the page's ScrollArea. */
  maxHeight?: number;
  overscan?: number;
};

const NO_ELEMENT = { current: null };

/** A grid of equal-width cells, mounting only the rows near the viewport. */
export function VirtualGrid<T>({
  items,
  render: Item,
  getKey,
  columnWidth,
  maxColumnCount = Infinity,
  gap = 0,
  estimateRowHeight,
  maxHeight,
  overscan = 4,
}: Props<T>) {
  const ref = useRef<HTMLDivElement>(null);
  const ownScroll = maxHeight !== undefined;
  const pageScrollRef = useScrollAreaRef();
  const scrollMargin = useScrollMargin(ownScroll ? NO_ELEMENT : ref);
  const width = useInnerWidth(ref);
  const columnCount = Math.max(
    1,
    Math.min(maxColumnCount, Math.floor((width + gap) / (columnWidth + gap)))
  );
  const cellWidth = width
    ? Math.floor((width - gap * (columnCount - 1)) / columnCount)
    : columnWidth;

  const virtualizer = useVirtualizer({
    // Until the box is measured every item would be its own row.
    count: width ? Math.ceil(items.length / columnCount) : 0,
    getScrollElement: () => (ownScroll ? ref.current : pageScrollRef?.current ?? null),
    estimateSize: () =>
      typeof estimateRowHeight === 'function' ? estimateRowHeight(cellWidth) : estimateRowHeight,
    overscan,
    gap,
    scrollMargin: ownScroll ? 0 : scrollMargin,
    initialOffset: () => (ownScroll ? 0 : pageScrollRef?.current?.scrollTop ?? 0),
    useScrollendEvent: true,
  });

  // Row heights are cached by index, and a new column count puts different cells in each row.
  useEffect(() => virtualizer.measure(), [virtualizer, columnCount]);

  const rows = (
    <div style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
      {virtualizer.getVirtualItems().map((row) => (
        <div
          key={String(row.key)}
          data-index={row.index}
          ref={virtualizer.measureElement}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            display: 'flex',
            gap,
            transform: `translateY(${row.start - virtualizer.options.scrollMargin}px)`,
          }}
        >
          {items.slice(row.index * columnCount, (row.index + 1) * columnCount).map((item) => (
            <Item key={getKey(item)} data={item} width={cellWidth} />
          ))}
        </div>
      ))}
    </div>
  );

  if (!ownScroll) return <div ref={ref}>{rows}</div>;
  return (
    <div ref={ref} style={{ maxHeight, overflowY: 'auto', scrollbarGutter: 'stable' }}>
      {rows}
    </div>
  );
}

/**
 * Width rows can use, excluding the scrollbar. Mantine's useElementSize reports the border
 * box, so cells sized from it overflow by the scrollbar's width.
 */
function useInnerWidth(ref: RefObject<HTMLDivElement>) {
  const [width, setWidth] = useState(0);
  useIsomorphicLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.clientWidth);
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}
