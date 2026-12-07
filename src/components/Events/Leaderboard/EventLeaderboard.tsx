import { Skeleton } from '@mantine/core';
import clsx from 'clsx';
import type { Key, ReactNode } from 'react';
import { Fragment } from 'react';

export const PODIUM_SIZE = 3;
// Wide podium order: #2, #1, #3, so the leader stands in the middle. On a phone #1 comes first.
const PODIUM_ORDER = ['@sm:order-2 @sm:-mt-4', '@sm:order-1', '@sm:order-3'];
// One or two entries have no steps to stand on: a centred row in rank order, each a podium card's
// width (a third of the row less its gaps).
const SHORT_PODIUM_CARD = '@sm:w-[calc((100%-1.5rem)/3)]';

const REST_LAYOUT = {
  grid: 'grid gap-3.5 [grid-template-columns:repeat(auto-fill,minmax(240px,1fr))]',
  list: 'm-0 flex list-none flex-col gap-1.5 p-0',
};

const MEDALS: Record<number, { background: string; color: string }> = {
  1: { background: 'linear-gradient(135deg, #ffe066, #f59f00)', color: '#2b1d00' },
  2: { background: 'linear-gradient(135deg, #f1f3f5, #adb5bd)', color: '#212529' },
  3: { background: 'linear-gradient(135deg, #f4a261, #b5651d)', color: '#2a1300' },
};

export function RankChip({ rank, className }: { rank: number; className?: string }) {
  const medal = MEDALS[rank];
  return (
    <span
      className={clsx(
        'inline-flex h-[30px] min-w-[38px] items-center justify-center rounded-full px-2 text-sm font-extrabold tabular-nums',
        !medal && 'border border-solid border-dark-4 bg-dark-5 text-white',
        className
      )}
      style={medal}
      data-testid="roster-rank"
    >
      <span className="opacity-55">#</span>
      {rank}
    </span>
  );
}

/**
 * An event's board: the first three entries stand on a podium, everyone after them follows as a
 * grid of cards or a list of rows. The board knows nothing about what is scored; each event draws
 * its own podium card and row.
 */
export function EventLeaderboard<T>({
  items,
  getKey,
  renderPodium,
  renderRest,
  rest = 'grid',
  testId,
}: {
  items: T[];
  getKey: (item: T) => Key;
  /** `index` is the item's place in `items`. */
  renderPodium: (item: T, index: number, className: string) => ReactNode;
  renderRest: (item: T, index: number) => ReactNode;
  rest?: keyof typeof REST_LAYOUT;
  /** Prefix for the podium and rest containers' test ids. */
  testId: string;
}) {
  const podium = items.slice(0, PODIUM_SIZE);
  const others = items.slice(PODIUM_SIZE);
  const full = podium.length === PODIUM_SIZE;
  const RestTag = rest === 'list' ? 'ol' : 'div';

  return (
    <>
      <div
        className={clsx(
          'grid grid-cols-2 items-stretch gap-3',
          full ? '@sm:grid-cols-3 @sm:pt-4' : '@sm:flex @sm:justify-center'
        )}
        data-testid={`${testId}-podium`}
      >
        {podium.map((item, i) => (
          <Fragment key={getKey(item)}>
            {renderPodium(
              item,
              i,
              full
                ? clsx(PODIUM_ORDER[i], i === 0 && 'col-span-2 @sm:col-span-1')
                : clsx(SHORT_PODIUM_CARD, podium.length === 1 && 'col-span-2')
            )}
          </Fragment>
        ))}
      </div>
      {others.length > 0 && (
        <RestTag className={REST_LAYOUT[rest]} data-testid={`${testId}-${rest}`}>
          {others.map((item, i) => (
            <Fragment key={getKey(item)}>{renderRest(item, i + PODIUM_SIZE)}</Fragment>
          ))}
        </RestTag>
      )}
    </>
  );
}

export function EventLeaderboardSkeleton({
  podiumHeight,
  restHeight,
  rest = 'grid',
  count = 6,
  testId,
}: {
  podiumHeight: number;
  restHeight: number;
  rest?: keyof typeof REST_LAYOUT;
  count?: number;
  testId: string;
}) {
  return (
    <div className="flex flex-col gap-3" data-testid={`${testId}-loading`}>
      <div className="grid grid-cols-2 gap-3 @sm:grid-cols-3">
        {Array.from({ length: PODIUM_SIZE }, (_, i) => (
          <Skeleton
            key={i}
            h={podiumHeight}
            radius="md"
            className={clsx(i === 0 && 'col-span-2 @sm:col-span-1')}
          />
        ))}
      </div>
      <div className={REST_LAYOUT[rest]}>
        {Array.from({ length: count }, (_, i) => (
          <Skeleton key={i} h={restHeight} radius="md" />
        ))}
      </div>
    </div>
  );
}
