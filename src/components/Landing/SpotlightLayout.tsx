import { useReducedMotion } from '@mantine/hooks';
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { useIsMobile } from '~/hooks/useIsMobile';
import type {
  SpotlightCardItem,
  SpotlightColor,
} from '~/server/schema/landing-spotlight-card.schema';

export const SPOTLIGHT_ADVANCE_MS = 6000;
/** "Also featured" tiles at `lg` and up, and on screens at least `WIDE` wide. */
const TILES = 2;
const WIDE_TILES = 4;

/** The panel behind the stage: the card's colour, darkened into the page's dark grey. */
const panelBackground = (color: SpotlightColor) =>
  `linear-gradient(120deg, color-mix(in srgb, var(--mantine-color-${color}-9) 20%, #1A1B1E) 0%, color-mix(in srgb, var(--mantine-color-${color}-9) 18%, #1A1B1E) 55%, #1A1B1E 100%)`;
const panelBorder = (color: SpotlightColor) =>
  `color-mix(in srgb, var(--mantine-color-${color}-6) 36%, transparent)`;

/**
 * A landing page's Featured hero, the Stage: a tinted panel with the active card's cover, its words
 * and buttons, and a thumbnail strip. At `lg` and up the cards that come next stand to the right as
 * "Also featured" tiles (four on screens 2200px and wider). The cards are a queue: next brings the
 * first tile on stage and sends the current card to the back, previous reverses it, and a tile or
 * thumbnail jumps to its card. Below `md` the stage stacks and advances every 6s until touched,
 * hovered or focused; at `md` and up it moves only on a click. The panel's colour fades between cards.
 *
 * Render props return elements (not hook calls): `cover` fills a square (or, on phones, 16:9) frame,
 * `words` is the badges, title, hook and buttons, `tile` an "Also featured" tile's content, `thumb`
 * a strip thumbnail's content.
 */
export function SpotlightLayout({
  items,
  cover: renderCover,
  words: renderWords,
  tile: renderTile,
  thumb: renderThumb,
}: {
  items: SpotlightCardItem[];
  cover: (item: SpotlightCardItem, size: 'stage' | 'preload') => ReactNode;
  words: (item: SpotlightCardItem) => ReactNode;
  tile: (item: SpotlightCardItem) => ReactNode;
  thumb: (item: SpotlightCardItem) => ReactNode;
}) {
  const isCompact = useIsMobile({ type: 'media', breakpoint: 'md' });
  const reducedMotion = useReducedMotion();
  const [selected, setSelected] = useState(0);
  const [paused, setPaused] = useState(false);
  const count = items.length;

  const autoAdvance = isCompact && !paused && !reducedMotion && count > 1;
  useEffect(() => {
    if (!autoAdvance) return;
    const timeout = setTimeout(
      () => setSelected((index) => (index + 1) % count),
      SPOTLIGHT_ADVANCE_MS
    );
    return () => clearTimeout(timeout);
  }, [autoAdvance, selected, count]);

  if (!count) return null;

  const active = selected < count ? selected : 0;
  const card = items[active];
  // The queue after the active card: what the tiles show and what next brings on stage.
  const queue = Array.from({ length: count - 1 }, (_, i) => (active + 1 + i) % count);
  const tiles = queue.slice(0, WIDE_TILES);
  const pause = () => setPaused(true);
  const go = (index: number) => setSelected(((index % count) + count) % count);
  const colors = [...new Set(items.map((item) => item.color))];

  return (
    <section
      aria-label="Featured"
      aria-roledescription="carousel"
      onPointerEnter={pause}
      onTouchStart={pause}
      onFocusCapture={pause}
      className="relative isolate flex gap-8 overflow-hidden rounded-2xl border border-solid p-4 transition-colors duration-700 max-md:flex-col max-md:gap-3 max-md:rounded-[14px] max-md:p-3 min-[2200px]:gap-9 min-[2200px]:p-[18px]"
      style={{ borderColor: panelBorder(card.color) }}
    >
      {/* One layer per colour, crossfading: a gradient itself cannot transition. */}
      {colors.map((color) => (
        <div
          key={color}
          aria-hidden
          data-panel-color={color}
          className={clsx(
            'absolute inset-0 -z-10 transition-opacity duration-700',
            color === card.color ? 'opacity-100' : 'opacity-0'
          )}
          style={{ background: panelBackground(color) }}
        />
      ))}

      <div
        className="relative aspect-square size-[260px] shrink-0 overflow-hidden rounded-xl bg-dark-5 lg:size-[308px] max-md:aspect-video max-md:size-auto max-md:w-full max-md:rounded-[10px] min-[2200px]:size-[384px]"
        data-testid="spotlight-cover"
      >
        {renderCover(card, 'stage')}
      </div>

      <div
        data-testid="spotlight-hero"
        className="flex min-w-0 flex-[0_1_520px] flex-col gap-3 pb-2 pt-3 max-md:flex-none max-md:p-0 min-[2200px]:flex-[0_1_640px] min-[2200px]:gap-3.5"
      >
        {renderWords(card)}
        <div className="grow max-md:hidden" />
        {count > 1 && (
          <div className="flex items-center gap-3 max-md:gap-2 max-md:pt-1">
            <div className="flex min-w-0 flex-1 gap-2 overflow-x-auto scrollbar-none max-md:gap-1.5">
              {items.map((item, index) => (
                <button
                  key={item.id}
                  type="button"
                  aria-label={`Show ${item.title}`}
                  aria-pressed={index === active}
                  onClick={() => go(index)}
                  className={clsx(
                    'relative size-11 shrink-0 overflow-hidden rounded-lg border border-solid p-0 transition-opacity max-md:size-9 max-md:rounded-[7px]',
                    index === active
                      ? 'border-white'
                      : 'border-white/15 opacity-60 hover:opacity-100'
                  )}
                >
                  {renderThumb(item)}
                </button>
              ))}
            </div>
            <span aria-live="polite" className="shrink-0 text-[13px] text-dark-1 max-md:text-xs">
              {active + 1} / {count}
            </span>
            <StageArrow label="Previous featured" onClick={() => go(active - 1)}>
              <IconChevronLeft size={16} />
            </StageArrow>
            <StageArrow label="Next featured" onClick={() => go(active + 1)}>
              <IconChevronRight size={16} />
            </StageArrow>
          </div>
        )}
      </div>

      {tiles.length > 0 && (
        <div className="flex min-w-[300px] flex-1 flex-col gap-2.5 max-lg:hidden">
          <div className="flex items-center justify-between px-0.5 pt-0.5 text-sm">
            <span className="font-bold text-dark-0">Also featured</span>
            <MoreCount
              count={count - 1 - Math.min(TILES, tiles.length)}
              className="min-[2200px]:hidden"
            />
            <MoreCount count={count - 1 - tiles.length} className="hidden min-[2200px]:inline" />
          </div>
          <div className="flex min-h-0 flex-1 gap-3.5">
            {tiles.map((index, position) => (
              <button
                key={items[index].id}
                type="button"
                data-testid="spotlight-tile"
                onClick={() => go(index)}
                className={clsx(
                  'relative min-w-0 flex-1 overflow-hidden rounded-xl border border-solid border-white/10 bg-dark-5 p-0 text-left [&_:is(img,video)]:transition-transform [&_:is(img,video)]:duration-300 hover:[&_:is(img,video)]:scale-105',
                  position >= TILES && 'hidden min-[2200px]:block'
                )}
              >
                {renderTile(items[index])}
              </button>
            ))}
          </div>
        </div>
      )}

      {count > 1 && (
        // Loaded ahead so next shows the photo, not its blurhash.
        <div className="hidden" aria-hidden>
          {renderCover(items[queue[0]], 'preload')}
        </div>
      )}
    </section>
  );
}

function StageArrow({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="flex size-8 shrink-0 items-center justify-center rounded-full border border-solid border-white/15 bg-white/[.08] p-0 text-white transition-colors hover:bg-white/15 max-md:hidden"
    >
      {children}
    </button>
  );
}

function MoreCount({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return <span className={clsx('text-dark-2', className)}>+{count} more</span>;
}
