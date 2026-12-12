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

/** The panel behind the stage: the card's colour, darkened into the page's dark grey. */
const panelBackground = (color: SpotlightColor) =>
  `linear-gradient(120deg, color-mix(in srgb, var(--mantine-color-${color}-9) 20%, #1A1B1E) 0%, color-mix(in srgb, var(--mantine-color-${color}-9) 18%, #1A1B1E) 55%, #1A1B1E 100%)`;
const panelBorder = (color: SpotlightColor) =>
  `color-mix(in srgb, var(--mantine-color-${color}-6) 36%, transparent)`;

/**
 * A landing page's Featured hero, the Stage: a tinted panel with the active card's cover, its words
 * and buttons, and a thumbnail strip. Next and previous step through the cards, wrapping, and a
 * thumbnail jumps to its card. Below `md` the stage stacks and auto-advances until touched,
 * hovered or focused; at `md` and up it moves only on a click. The panel's colour fades between cards.
 *
 * Render props return elements (not hook calls): `cover` fills a square (or, on phones, 16:9) frame,
 * `words` is the badges, title, hook and buttons, `thumb` a strip thumbnail's content.
 */
export function SpotlightLayout({
  items,
  cover: renderCover,
  words: renderWords,
  thumb: renderThumb,
}: {
  items: SpotlightCardItem[];
  cover: (item: SpotlightCardItem, size: 'stage' | 'preload') => ReactNode;
  words: (item: SpotlightCardItem) => ReactNode;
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
      className="relative isolate flex gap-8 overflow-hidden rounded-2xl border border-solid p-4 transition-colors duration-700 max-md:flex-col max-md:gap-3 max-md:rounded-[14px] max-md:p-3 min-[2200px]:gap-9 min-[2200px]:rounded-[18px] min-[2200px]:p-[18px]"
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
        className="flex min-w-0 flex-1 flex-col gap-3 pb-2 pt-3 max-md:flex-none max-md:p-0 min-[2200px]:gap-3.5"
      >
        {/* Capped so the hook keeps a readable line length on wide screens. */}
        <div className="flex max-w-[720px] flex-col gap-3 min-[2200px]:max-w-[880px] min-[2200px]:gap-3.5">
          {renderWords(card)}
        </div>
        <div className="grow max-md:hidden" />
        {count > 1 && (
          <div className="flex items-center gap-3 max-md:gap-2 max-md:pt-1">
            <div className="flex min-w-0 gap-2 overflow-x-auto scrollbar-none max-md:flex-1 max-md:gap-1.5">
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

      {count > 1 && (
        // Loaded ahead so next shows the photo, not its blurhash.
        <div className="hidden" aria-hidden>
          {renderCover(items[(active + 1) % count], 'preload')}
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
