import type { ReactNode } from 'react';
import { useState } from 'react';
import { MASONRY_GAP } from '~/components/MasonryColumns/masonry.utils';
import { SONG_CARD_TEXT_HEIGHT, SONG_COVER_RATIO } from '~/components/Music/song-card.constants';
import { useIsomorphicLayoutEffect } from '~/hooks/useIsomorphicLayoutEffect';
import { useResizeObserver } from '~/hooks/useResizeObserver';

export const SONG_CARD_COVER = { width: 1000, height: 1000 * SONG_COVER_RATIO };
// `MasonryColumnsVirtual` draws a lone column up to `max-w-[450px]` but sizes its items at the
// column width.
const SINGLE_COLUMN_MAX_WIDTH = 450;

/** At the drawn width when the feed has one column, so the cover keeps its ratio. */
export function songCardHeight(args: { width: number; height: number }, feedWidth: number) {
  const singleColumn = feedWidth > 0 && feedWidth < args.width * 2 + MASONRY_GAP;
  const coverHeight = singleColumn
    ? Math.min(feedWidth, SINGLE_COLUMN_MAX_WIDTH) * SONG_COVER_RATIO
    : args.height;
  return coverHeight + SONG_CARD_TEXT_HEIGHT;
}

/** Renders `children` with the feed's width, 0 until it is measured (before paint on the client). */
export function FeedWidth({ children }: { children: (width: number) => ReactNode }) {
  const [width, setWidth] = useState(0);
  const ref = useResizeObserver<HTMLDivElement>((entry) => setWidth(entry.contentRect.width));
  useIsomorphicLayoutEffect(() => setWidth(ref.current?.clientWidth ?? 0), []);
  return <div ref={ref}>{children(width)}</div>;
}
