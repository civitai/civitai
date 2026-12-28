import { useReducedMotion } from '@mantine/hooks';
import {
  IconChevronLeft,
  IconChevronRight,
  IconPlayerPauseFilled,
  IconPlayerPlayFilled,
} from '@tabler/icons-react';
import clsx from 'clsx';
import type { CSSProperties, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useIsMobile } from '~/hooks/useIsMobile';
import { useResizeObserver } from '~/hooks/useResizeObserver';
import type {
  SpotlightCardItem,
  SpotlightColor,
} from '~/server/schema/landing-spotlight-card.schema';
import styles from './SpotlightLayout.module.scss';

export const SPOTLIGHT_ADVANCE_MS = 6000;

const TILE_GAP = 14;
/** The "Up next" row above the tiles, and the gap under it: a tile is square in the height left. */
const UP_NEXT_HEADER = 42;
/** The words column keeps at least this much room; past it, the upcoming cards take the space. */
const WORDS_MIN = 300;
/** Past this many upcoming cards, a wider screen gives the room to the words. */
const MAX_TILES = 3;

/** The panel behind the stage: the card's colour, darkened into the page's dark grey. */
const panelBackground = (color: SpotlightColor) =>
  `linear-gradient(120deg, color-mix(in srgb, var(--mantine-color-${color}-9) 20%, #1A1B1E) 0%, color-mix(in srgb, var(--mantine-color-${color}-9) 18%, #1A1B1E) 55%, #1A1B1E 100%)`;
const panelBorder = (color: SpotlightColor) =>
  `color-mix(in srgb, var(--mantine-color-${color}-6) 36%, transparent)`;

const edgeMask = ({ start, end }: { start: boolean; end: boolean }) =>
  start || end
    ? `linear-gradient(to right, ${
        start ? 'transparent' : '#000'
      } 0, #000 28px, #000 calc(100% - 28px), ${end ? 'transparent' : '#000'} 100%)`
    : undefined;

function tilesThatFit(stageWidth: number, coverWidth: number, coverHeight: number, gap: number) {
  const tileWidth = Math.max(0, coverHeight - UP_NEXT_HEADER);
  const room = stageWidth - coverWidth - 2 * gap - WORDS_MIN;
  return { tileWidth, fit: Math.max(0, Math.floor((room + TILE_GAP) / (tileWidth + TILE_GAP))) };
}

/**
 * A landing page's Featured hero, the Stage (docs/features/models-landing.md).
 *
 * Render props return elements (not hook calls): `cover` fills a square (or, on phones, 16:9) frame,
 * `words` is the badges, title and hook, `actions` the buttons, `tile` an upcoming card's content,
 * `thumb` a strip thumbnail's content.
 */
export function SpotlightLayout({
  items,
  cover: renderCover,
  words: renderWords,
  actions: renderActions,
  tile: renderTile,
  thumb: renderThumb,
}: {
  items: SpotlightCardItem[];
  cover: (item: SpotlightCardItem, size: 'stage' | 'preload') => ReactNode;
  words: (item: SpotlightCardItem) => ReactNode;
  actions: (item: SpotlightCardItem) => ReactNode;
  tile: (item: SpotlightCardItem) => ReactNode;
  thumb: (item: SpotlightCardItem) => ReactNode;
}) {
  const isCompact = useIsMobile({ type: 'media', breakpoint: 'md' });
  const reducedMotion = useReducedMotion();
  const [selected, setSelected] = useState(0);
  const [dir, setDir] = useState<'next' | 'prev'>('next');
  // Bumped on every change of card, so the progress bar restarts even when the card is the same.
  const [cycle, setCycle] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [paused, setPaused] = useState(false);
  const [room, setRoom] = useState({ fit: 0, tileWidth: 0 });
  const coverRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const swipeFrom = useRef<{ x: number; y: number } | null>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  const readEdges = () => {
    const strip = stripRef.current;
    if (!strip) return;
    const start = strip.scrollLeft > 1;
    const end = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1;
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  };
  const stageRef = useResizeObserver<HTMLElement>((entry) => {
    const cover = coverRef.current;
    if (!cover) return;
    const gap = parseFloat(getComputedStyle(entry.target).columnGap) || 0;
    const next = tilesThatFit(entry.contentRect.width, cover.offsetWidth, cover.offsetHeight, gap);
    setRoom((prev) => (prev.fit === next.fit && prev.tileWidth === next.tileWidth ? prev : next));
  });
  const count = items.length;

  const rotates = !reducedMotion && count > 1;

  // Keeps the active thumbnail in view as the stage rotates; scrolls the strip only, never the page.
  useEffect(() => {
    const strip = stripRef.current;
    const thumb = strip?.children[selected] as HTMLElement | undefined;
    if (!strip || !thumb) return readEdges();
    strip.scrollTo({
      left: thumb.offsetLeft - strip.offsetLeft - (strip.clientWidth - thumb.offsetWidth) / 2,
      behavior: reducedMotion ? 'auto' : 'smooth',
    });
    readEdges();
  }, [selected, isCompact, count, reducedMotion]);
  // A phone-width stage fills the screen, so a resting mouse would hold it for good: hover holds only beside the words.
  const held = paused || (hovered && !isCompact) || focused;

  if (!count) return null;

  const active = selected < count ? selected : 0;
  const card = items[active];
  const go = (index: number, direction: 'next' | 'prev' = index < active ? 'prev' : 'next') => {
    // The focused link, button or tile may belong to the outgoing card and unmount with it.
    const stage = stageRef.current;
    if (stage && stage !== document.activeElement && stage.contains(document.activeElement)) {
      stage.focus({ preventScroll: true });
    }
    setDir(direction);
    setSelected(((index % count) + count) % count);
    setCycle((n) => n + 1);
  };
  const colors = [...new Set(items.map((item) => item.color))];
  // 0 when compact: the strip replaces the tiles.
  const shown = isCompact ? 0 : Math.min(room.fit, count - 1, MAX_TILES);
  const tiles = Array.from({ length: shown }, (_, i) => (active + 1 + i) % count);

  const counter = (
    <span aria-live="polite" className="shrink-0 text-[13px] text-dark-1 max-md:sr-only">
      {active + 1} / {count}
    </span>
  );
  const arrows = (
    <>
      {rotates && (
        <StageButton
          label={paused ? 'Play featured rotation' : 'Pause featured rotation'}
          onClick={() => setPaused((value) => !value)}
        >
          {paused ? <IconPlayerPlayFilled size={14} /> : <IconPlayerPauseFilled size={14} />}
        </StageButton>
      )}
      <StageButton
        label="Previous featured"
        className="max-md:hidden"
        onClick={() => go(active - 1, 'prev')}
      >
        <IconChevronLeft size={16} />
      </StageButton>
      <StageButton
        label="Next featured"
        className="max-md:hidden"
        onClick={() => go(active + 1, 'next')}
      >
        <IconChevronRight size={16} />
      </StageButton>
    </>
  );

  return (
    <section
      ref={stageRef}
      aria-label="Featured"
      aria-roledescription="carousel"
      onPointerEnter={(event) => event.pointerType === 'mouse' && setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        event.preventDefault();
        if (event.key === 'ArrowRight') go(active + 1, 'next');
        else go(active - 1, 'prev');
      }}
      // Only keyboard focus holds the stage: a click inside it would otherwise hold it after the mouse left.
      onFocus={(event) => event.target.matches(':focus-visible') && setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
      className="relative isolate flex gap-8 overflow-hidden rounded-2xl border outline-none focus-visible:ring-2 focus-visible:ring-white/70 border-solid p-4 transition-colors duration-700 max-md:flex-col max-md:gap-3 max-md:rounded-[14px] max-md:p-3 min-[2200px]:gap-9 min-[2200px]:rounded-[18px] min-[2200px]:p-[18px]"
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
        ref={coverRef}
        onTouchStart={(event) => {
          const touch = event.touches[0];
          swipeFrom.current = { x: touch.clientX, y: touch.clientY };
        }}
        onTouchEnd={(event) => {
          const from = swipeFrom.current;
          swipeFrom.current = null;
          const touch = event.changedTouches[0];
          if (!from || count < 2) return;
          const dx = touch.clientX - from.x;
          if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(touch.clientY - from.y)) return;
          if (dx < 0) go(active + 1, 'next');
          else go(active - 1, 'prev');
        }}
        className="relative aspect-square size-[260px] shrink-0 overflow-hidden rounded-xl bg-dark-5 lg:size-[308px] max-md:aspect-video max-md:size-auto max-md:w-full max-md:rounded-[10px] min-[2200px]:size-[384px]"
        data-testid="spotlight-cover"
      >
        <div key={card.id} data-dir={dir} className={clsx(styles.enter, 'size-full')}>
          {renderCover(card, 'stage')}
        </div>
      </div>

      <div
        data-testid="spotlight-hero"
        className="flex min-w-0 flex-1 flex-col gap-3 pb-2 pt-3 max-md:flex-none max-md:p-0 min-[2200px]:gap-3.5"
      >
        {/* Capped so the hook keeps a readable line length on wide screens. */}
        <div
          key={card.id}
          data-dir={dir}
          className={clsx(
            styles.enter,
            'flex max-w-[720px] flex-col gap-3 min-[2200px]:max-w-[880px] min-[2200px]:gap-3.5'
          )}
        >
          {renderWords(card)}
        </div>
        <div className="grow max-md:hidden" />
        <div key={`${card.id}-actions`} data-dir={dir} className={styles.enter}>
          {renderActions(card)}
        </div>
        {shown === 0 && count > 1 && (
          <div className="flex items-center gap-3 max-md:gap-2 max-md:pt-1">
            <div
              ref={stripRef}
              onScroll={readEdges}
              className="flex min-w-0 gap-2 overflow-x-auto scrollbar-none max-md:flex-1 max-md:gap-1.5"
              style={{ maskImage: edgeMask(edges) }}
            >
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
            {counter}
            {arrows}
          </div>
        )}
      </div>

      {shown > 0 && (
        <div className="flex shrink-0 flex-col gap-2.5" data-testid="spotlight-up-next">
          <div className="flex items-center gap-3">
            <span className="grow text-sm font-bold text-dark-0">Up next</span>
            {counter}
            {arrows}
          </div>
          <div
            key={cycle}
            data-dir={dir}
            className={clsx(styles.shift, 'flex gap-3.5')}
            style={{ '--shift': `${room.tileWidth + TILE_GAP}px` } as CSSProperties}
          >
            {tiles.map((index) => (
              <button
                key={items[index].id}
                type="button"
                aria-label={`Show ${items[index].title}`}
                data-testid="spotlight-tile"
                onClick={() => go(index, 'next')}
                style={{ width: room.tileWidth, height: room.tileWidth }}
                className="relative shrink-0 overflow-hidden rounded-xl border border-solid border-white/10 bg-dark-5 p-0 text-left [&_:is(img,video)]:transition-transform [&_:is(img,video)]:duration-300 hover:[&_:is(img,video)]:scale-105"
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
          {renderCover(items[(active + 1) % count], 'preload')}
        </div>
      )}
      {rotates && (
        <div aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 bg-white/10">
          <div
            key={cycle}
            data-testid="spotlight-progress"
            className={clsx(styles.progress, 'h-full bg-white/70')}
            style={{
              animationDuration: `${SPOTLIGHT_ADVANCE_MS}ms`,
              animationPlayState: held ? 'paused' : 'running',
            }}
            onAnimationEnd={() => go(active + 1, 'next')}
          />
        </div>
      )}
    </section>
  );
}

function StageButton({
  label,
  className,
  onClick,
  children,
}: {
  label: string;
  className?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className={clsx(
        'flex size-8 shrink-0 items-center justify-center rounded-full border border-solid border-white/15 bg-white/[.08] p-0 text-white transition-colors hover:bg-white/15',
        className
      )}
    >
      {children}
    </button>
  );
}
