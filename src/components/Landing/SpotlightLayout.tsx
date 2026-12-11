import { useReducedMotion } from '@mantine/hooks';
import clsx from 'clsx';
import type { CSSProperties, ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { useIsMobile } from '~/hooks/useIsMobile';
import type { SpotlightCardItem } from '~/server/schema/landing-spotlight-card.schema';

export const SPOTLIGHT_ADVANCE_MS = 6000;

/** The hero's two columns plus one per two other items, at most five. */
const spotlightColumns = (count: number) => Math.min(2 + Math.ceil((count - 1) / 2), 5);

/**
 * A landing page's Featured hero. At `md` and up: fixed fifth-width columns (so a tile is the same
 * size on every page) of a section at most 1664px wide and centred (square tiles would otherwise grow
 * taller with the screen; 1664 is five model-card feed columns, so the hero lines up with the feed
 * until the feed steps wider), the first card as a big tile beside the rest, two per column (a 3x2 grid at
 * 7), every small tile square, so an odd number leaves the last column's lower cell empty. Below
 * `md`: one hero tile plus a thumbnail strip of every item, auto-advancing until touched, hovered or
 * focused.
 *
 * Each render prop returns an element (not hook calls): `hero` for the big tile, `tile` for a grid
 * tile (`select` brings it into the hero), `thumb` for a strip thumbnail's content, `preload` for
 * the next hero's cover.
 */
export function SpotlightLayout({
  items,
  hero: renderHero,
  tile: renderTile,
  thumb: renderThumb,
  preload: renderPreload,
}: {
  items: SpotlightCardItem[];
  hero: (item: SpotlightCardItem) => ReactNode;
  tile: (item: SpotlightCardItem, select: () => void) => ReactNode;
  thumb: (item: SpotlightCardItem) => ReactNode;
  preload: (item: SpotlightCardItem) => ReactNode;
}) {
  const isCompact = useIsMobile({ type: 'media', breakpoint: 'md' });
  const reducedMotion = useReducedMotion();
  const [selected, setSelected] = useState(0);
  const [paused, setPaused] = useState(false);

  const autoAdvance = isCompact && !paused && !reducedMotion && items.length > 1;
  useEffect(() => {
    if (!autoAdvance) return;
    const timeout = setTimeout(
      () => setSelected((index) => (index + 1) % items.length),
      SPOTLIGHT_ADVANCE_MS
    );
    return () => clearTimeout(timeout);
  }, [autoAdvance, selected, items.length]);

  if (!items.length) return null;

  const heroIndex = selected < items.length ? selected : 0;
  const hero = items[heroIndex];
  const pause = () => setPaused(true);
  // Loaded ahead so an advance shows the photo, not its blurhash.
  const next = isCompact && items.length > 1 ? items[(heroIndex + 1) % items.length] : null;

  return (
    <section
      aria-label="Featured"
      className="mx-auto flex w-full max-w-[1664px] flex-col gap-5 max-md:gap-2.5"
    >
      <div
        // 80px = the four gap-5 gaps; keep in step with the gap.
        className="grid grid-cols-1 gap-5 md:[grid-template-columns:repeat(var(--spotlight-columns),calc((100%-80px)/5))]"
        style={{ '--spotlight-columns': spotlightColumns(items.length) } as CSSProperties}
      >
        <div
          data-testid="spotlight-hero"
          className="col-span-2 row-span-2 max-md:col-span-1"
          onPointerEnter={pause}
          onTouchStart={pause}
          onFocusCapture={pause}
        >
          {renderHero(hero)}
        </div>
        {!isCompact &&
          items.map((item, index) =>
            index === heroIndex ? null : (
              // grid, not block: an inline tile (a link) would not fill the cell.
              <div key={item.id} className="grid">
                {renderTile(item, () => setSelected(index))}
              </div>
            )
          )}
      </div>
      {next && (
        <div className="hidden" aria-hidden>
          {renderPreload(next)}
        </div>
      )}
      {items.length > 1 && (
        <div className="flex gap-2 overflow-x-auto scrollbar-none md:hidden">
          {items.map((item, index) => {
            const isSelected = index === heroIndex;
            return (
              <button
                key={item.id}
                type="button"
                aria-label={`Show ${item.title}`}
                aria-pressed={isSelected}
                onClick={() => {
                  pause();
                  setSelected(index);
                }}
                className={clsx(
                  'relative size-11 shrink-0 overflow-hidden rounded-lg border-2 border-solid p-0 transition-opacity',
                  isSelected ? 'border-blue-6' : 'border-transparent opacity-60 hover:opacity-100'
                )}
              >
                {renderThumb(item)}
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
