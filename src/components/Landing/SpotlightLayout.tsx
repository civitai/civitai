import { useReducedMotion } from '@mantine/hooks';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { useIsMobile } from '~/hooks/useIsMobile';

export const SPOTLIGHT_ADVANCE_MS = 6000;

type SpotlightLayoutItem = { id: number; title: string };

// Static class names, so Tailwind sees them: the hero's two columns plus one per two other items.
const GRID_COLUMNS = ['grid-cols-2', 'grid-cols-3', 'grid-cols-4', 'grid-cols-5'] as const;
const gridColumns = (count: number) =>
  GRID_COLUMNS[Math.min(Math.ceil((count - 1) / 2), GRID_COLUMNS.length - 1)];

/**
 * A landing page's Featured hero. With `strip`, one hero tile plus a thumbnail strip at every width
 * (/music, whose Rising section below is already a big tile and six). Otherwise, at `md` and up: the first item as a big tile beside the rest, two
 * per column (a 3x2 grid at 7), with only as many columns as they fill; with an odd count the first
 * small tile is as tall as the hero. Below `md`: one hero tile plus a thumbnail strip of every
 * item, auto-advancing until touched.
 *
 * Each render prop returns an element (not hook calls): `hero` for the big tile, `tile` for a grid
 * tile (unused with `strip`), `thumb` for a strip thumbnail's content, `preload` for the next hero's cover.
 */
export function SpotlightLayout<T extends SpotlightLayoutItem>({
  items,
  hero: renderHero,
  tile: renderTile,
  thumb: renderThumb,
  preload: renderPreload,
  strip = false,
}: {
  items: T[];
  hero: (item: T) => ReactNode;
  tile?: (item: T) => ReactNode;
  thumb: (item: T) => ReactNode;
  preload: (item: T) => ReactNode;
  strip?: boolean;
}) {
  const isMobile = useIsMobile({ type: 'media', breakpoint: 'md' });
  const isCompact = strip || isMobile;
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

  const heroIndex = isCompact && selected < items.length ? selected : 0;
  const hero = items[heroIndex];
  const pause = () => setPaused(true);
  // Loaded ahead so an advance shows the photo, not its blurhash.
  const next = isCompact && items.length > 1 ? items[(heroIndex + 1) % items.length] : null;

  return (
    <section
      aria-label="Featured"
      className={clsx('flex flex-col', strip ? 'gap-2.5 md:gap-4' : 'gap-5 max-md:gap-2.5')}
    >
      <div
        className={clsx(
          'grid',
          strip
            ? 'grid-cols-1'
            : [
                'gap-5 max-md:grid-cols-1',
                gridColumns(items.length),
                // A lone item would otherwise stretch to a page-wide square.
                items.length === 1 && 'md:max-w-[440px]',
              ]
        )}
      >
        <div
          data-testid="spotlight-hero"
          className={clsx(!strip && 'col-span-2 row-span-2 max-md:col-span-1')}
          onPointerEnter={pause}
          onTouchStart={pause}
          onFocusCapture={pause}
        >
          {renderHero(hero)}
        </div>
        {!isCompact &&
          renderTile &&
          items.slice(1).map((item, index, rest) => (
            <div
              key={item.id}
              // A grid, so the tile is laid out as a block and fills the cell even when it is an inline element (a link).
              className={clsx(
                'grid',
                rest.length % 2 === 1 && index === 0 && 'row-span-2 [&>*]:aspect-auto'
              )}
            >
              {renderTile(item)}
            </div>
          ))}
      </div>
      {next && (
        <div className="hidden" aria-hidden>
          {renderPreload(next)}
        </div>
      )}
      {items.length > 1 && (
        <div
          className={clsx(
            'flex gap-2 overflow-x-auto scrollbar-none',
            strip ? 'md:gap-3' : 'md:hidden'
          )}
        >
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
                  strip && 'md:size-[72px] md:rounded-[10px]',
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
