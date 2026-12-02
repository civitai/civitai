import { Skeleton } from '@mantine/core';
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import clsx from 'clsx';
import { useEffect, useState } from 'react';
import { ModelCard } from '~/components/Cards/ModelCard';

type LandingHeadingProps = {
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
};

export function LandingHeading({ icon, title, subtitle, action }: LandingHeadingProps) {
  return (
    <div className="flex flex-wrap items-center gap-2.5 max-sm:gap-2">
      <span className="flex shrink-0 items-center text-black dark:text-white">{icon}</span>
      <h2 className="text-2xl font-bold leading-tight text-black max-sm:text-xl max-sm:leading-6 dark:text-white">
        {title}
      </h2>
      {subtitle && (
        <span className="text-sm text-gray-6 max-sm:hidden dark:text-dark-2">{subtitle}</span>
      )}
      {action}
    </div>
  );
}

// The feed's ModelCard needs about 220px for its chips, stats and title; narrower crowds them.
const cardWidth = 'w-[220px] shrink-0';

/** A row of model cards that scrolls sideways, with next/previous buttons on desktop. */
function ShelfRow({ children }: { children: React.ReactNode }) {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [canScroll, setCanScroll] = useState({ back: false, forward: false });

  useEffect(() => {
    if (!node) return;
    const update = () =>
      setCanScroll({
        back: node.scrollLeft > 0,
        forward: node.scrollLeft < node.scrollWidth - node.clientWidth - 1,
      });
    update();
    const resizeObserver = new ResizeObserver(update);
    resizeObserver.observe(node);
    node.addEventListener('scroll', update, { passive: true });
    return () => {
      resizeObserver.disconnect();
      node.removeEventListener('scroll', update);
    };
  }, [node]);

  const scroll = (direction: 1 | -1) =>
    node?.scrollBy({ left: direction * node.clientWidth * 0.8, behavior: 'smooth' });

  return (
    <div className="relative">
      <div
        ref={setNode}
        className="flex gap-4 overflow-x-auto scrollbar-none max-sm:gap-3"
        role="list"
      >
        {children}
      </div>
      {canScroll.back && (
        <ShelfButton side="left" onClick={() => scroll(-1)} label="Scroll left">
          <IconChevronLeft size={18} />
        </ShelfButton>
      )}
      {canScroll.forward && (
        <ShelfButton side="right" onClick={() => scroll(1)} label="Scroll right">
          <IconChevronRight size={18} />
        </ShelfButton>
      )}
    </div>
  );
}

function ShelfButton({
  side,
  onClick,
  label,
  children,
}: {
  side: 'left' | 'right';
  onClick: () => void;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={clsx(
        'pointer-events-none absolute inset-y-0 z-10 flex w-[120px] items-center max-sm:hidden',
        side === 'right'
          ? 'right-0 justify-end bg-gradient-to-l from-white to-transparent dark:from-dark-7'
          : 'left-0 justify-start bg-gradient-to-r from-white to-transparent dark:from-dark-7'
      )}
    >
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        className="pointer-events-auto mx-2 flex size-9 items-center justify-center rounded-full border border-solid border-gray-3 bg-white text-black shadow-sm dark:border-dark-4 dark:bg-dark-5 dark:text-white"
      >
        {children}
      </button>
    </div>
  );
}

type LandingShelfProps = LandingHeadingProps & {
  models: React.ComponentProps<typeof ModelCard>['data'][];
};

export function LandingShelf({ models, ...heading }: LandingShelfProps) {
  return (
    <section className="flex flex-col gap-4 max-sm:gap-3">
      <LandingHeading {...heading} />
      <ShelfRow>
        {models.map((model) => (
          <div key={model.id} className={cardWidth} role="listitem">
            <ModelCard data={model} forceInView compact />
          </div>
        ))}
      </ShelfRow>
    </section>
  );
}

export function LandingShelfSkeleton(heading: LandingHeadingProps) {
  return (
    <section className="flex flex-col gap-4 max-sm:gap-3">
      <LandingHeading {...heading} />
      <div className="flex gap-4 overflow-hidden max-sm:gap-3">
        {Array.from({ length: 8 }, (_, i) => (
          <Skeleton key={i} className={clsx(cardWidth, 'aspect-[7/9]')} radius="md" />
        ))}
      </div>
    </section>
  );
}
