import { Alert, Loader, Paper, SegmentedControl, Skeleton, Text } from '@mantine/core';
import clsx from 'clsx';
import { useMemo } from 'react';
import { openDialog } from '~/components/Dialog/openDialog';
import { HatArt } from '~/components/Events/ScoredEvent/HatArt';
import { IconTreeFarmPine } from './TreeFarmPineIcon';
import { slotPlan } from '~/components/Events/ScoredEvent/roster/roster-cards.utils';
import { Stat } from '~/components/Events/ScoredEvent/roster/RosterStat';
import { EVENT_CARD_SURFACE } from '~/components/Events/ScoredEvent/scored-event.utils';
import { InViewLoader } from '~/components/InView/InViewLoader';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import type { RouterOutput } from '~/types/router';
import { numberWithCommas } from '~/utils/number-helpers';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { TREE_FARM_FALLBACK_NAME } from './tree-farm.types';

type CheerItem = RouterOutput['treeFarm']['getRoster']['items'][number];
export type CheerSort = 'owned' | 'ornaments' | 'trees';

const SORTS: { value: CheerSort; label: string }[] = [
  { value: 'owned', label: 'Ornaments owned' },
  { value: 'ornaments', label: 'Ornaments placed' },
  { value: 'trees', label: 'Trees helped ship' },
];
const PAGE_SIZE = 24;
const PREVIEW_SIZE = 10;
const GRID = 'grid gap-3.5 [grid-template-columns:repeat(auto-fill,minmax(240px,1fr))]';
// Two columns on a wide card, filled down (1 to 5, then 6 to 10), like the birthday hats list.
const LIST =
  'm-0 grid list-none gap-2 p-0 @md:grid-flow-col @md:grid-cols-2 @md:grid-rows-5 @md:gap-x-3';
const SHELF_SLOTS = 6;
const COLOR = 'var(--mantine-color-green-6)';
const GLOW = 'var(--mantine-color-yellow-5)';

export function useSetCheerOptIn() {
  const utils = trpc.useUtils();
  return trpc.treeFarm.setRosterOptIn.useMutation({
    onSuccess: async (result) => {
      utils.treeFarm.getMyRosterOptIn.setData(undefined, result);
      await Promise.all([
        utils.treeFarm.getMyRosterOptIn.invalidate(),
        utils.treeFarm.getRoster.invalidate(),
        utils.treeFarm.getLeaderboard.invalidate(),
        utils.treeFarm.getMyRanks.invalidate(),
      ]);
    },
    onError: (error) => showErrorNotification({ title: 'Could not save', error }),
  });
}

function openShelf(item: CheerItem) {
  openDialog(() => import('~/components/Events/ScoredEvent/roster/RosterHatsModal'), {
    username: item.user?.username ?? TREE_FARM_FALLBACK_NAME,
    hats: item.shelf.map((o) => ({ ...o, worn: false })),
    glow: GLOW,
    noun: 'ornaments',
  });
}

function Stats({ item, sort }: { item: CheerItem; sort: CheerSort }) {
  return (
    <div className="grid grid-cols-3 rounded-md bg-gray-1 dark:bg-dark-8" data-testid="cheer-stats">
      <Stat label="owned" active={sort === 'owned'} color={COLOR}>
        {numberWithCommas(item.owned)}
      </Stat>
      <Stat label="placed" active={sort === 'ornaments'} color={COLOR}>
        {numberWithCommas(item.ornaments)}
      </Stat>
      <Stat label={item.trees === 1 ? 'tree' : 'trees'} active={sort === 'trees'} color={COLOR}>
        {numberWithCommas(item.trees)}
      </Stat>
    </div>
  );
}

function Shelf({ item }: { item: CheerItem }) {
  if (!item.shelf.length) return null;
  const { shown, more } = slotPlan(item.shelf.length, SHELF_SLOTS);
  return (
    <div className="grid grid-cols-6 gap-1.5" data-testid="cheer-shelf">
      {item.shelf.slice(0, shown).map((o) => (
        <HatArt key={o.cosmeticId} url={o.url} width={96} />
      ))}
      {more > 0 && (
        <button
          type="button"
          onClick={() => openShelf(item)}
          aria-label={`See all ${more} more ornaments`}
          className="grid aspect-square w-full place-items-center rounded-md border-0 bg-gray-2 text-sm font-extrabold tabular-nums dark:bg-dark-5"
          data-testid="cheer-more"
        >
          +{more}
        </button>
      )}
    </div>
  );
}

function Who({ item, avatarSize = 40 }: { item: CheerItem; avatarSize?: number }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-black dark:text-white">
      {item.user ? (
        <UserAvatar user={item.user} avatarSize={avatarSize} withUsername linkToProfile />
      ) : (
        <Text fw={800} truncate>
          {TREE_FARM_FALLBACK_NAME}
        </Text>
      )}
    </div>
  );
}

function Showcase({
  item,
  width,
  className,
}: {
  item: CheerItem;
  width: number;
  className?: string;
}) {
  // None owned or hung, or the showcase read failed: tree art, not a blank card.
  if (!item.showcase)
    return (
      <div
        data-testid="cheer-showcase-placeholder"
        className={clsx('flex aspect-square w-full items-center justify-center', className)}
      >
        <IconTreeFarmPine className="size-3/5 text-green-6 opacity-80" aria-hidden />
      </div>
    );
  return (
    <div data-testid="cheer-showcase">
      <HatArt url={item.showcase.url} color={GLOW} width={width} className={className} />
    </div>
  );
}

/** The celebration page's card: every player's showcase ornament is its hero. */
function CheerCard({ item, sort }: { item: CheerItem; sort: CheerSort }) {
  return (
    <Paper
      withBorder
      radius="md"
      className={clsx('overflow-hidden', EVENT_CARD_SURFACE)}
      data-testid="cheer-card"
    >
      <div
        className="h-3"
        style={{ background: `linear-gradient(90deg, ${COLOR}, ${GLOW})` }}
        aria-hidden
      />
      <div className="flex flex-col gap-3 p-3">
        <Showcase item={item} width={256} className="!aspect-[5/4]" />
        <Who item={item} />
        <Stats item={item} sort={sort} />
        <Shelf item={item} />
      </div>
    </Paper>
  );
}

/** The event page's slim row: showcase ornament, who, and their counts on one line. */
function CheerRow({ item, sort }: { item: CheerItem; sort: CheerSort }) {
  const counts: [CheerSort, number, string][] = [
    ['owned', item.owned, 'owned'],
    ['ornaments', item.ornaments, 'placed'],
    ['trees', item.trees, item.trees === 1 ? 'tree' : 'trees'],
  ];
  return (
    <li
      className={clsx(
        'flex items-center gap-3 rounded-md border border-solid border-gray-3 py-1.5 pl-1.5 pr-3 dark:border-dark-4',
        EVENT_CARD_SURFACE
      )}
      data-testid="cheer-row"
    >
      <div className="w-10 shrink-0">
        <Showcase item={item} width={96} />
      </div>
      <div className="min-w-0 flex-1">
        <Who item={item} avatarSize={24} />
      </div>
      <div className="flex shrink-0 gap-3 text-sm tabular-nums text-gray-6 dark:text-dark-1">
        {counts.map(([key, value, label]) => (
          <span key={key}>
            <b
              className={clsx('text-black dark:text-white', sort === key && 'underline')}
              style={
                sort === key
                  ? { textDecorationColor: COLOR, textDecorationThickness: 2 }
                  : undefined
              }
            >
              {numberWithCommas(value)}
            </b>{' '}
            {label}
          </span>
        ))}
      </div>
    </li>
  );
}

export function CheerSortTabs({
  sort,
  onChange,
}: {
  sort: CheerSort;
  onChange: (sort: CheerSort) => void;
}) {
  return (
    <SegmentedControl
      value={sort}
      onChange={(v) => onChange(v as CheerSort)}
      data={SORTS}
      size="xs"
      radius="xl"
    />
  );
}

function useCheerRoster(sort: CheerSort, preview?: boolean) {
  return trpc.treeFarm.getRoster.useInfiniteQuery(
    { sort, limit: preview ? PREVIEW_SIZE : PAGE_SIZE },
    {
      // An empty page means the server's opt-in read failed: stop rather than page to the cap.
      getNextPageParam: (page) => (page.items.length ? page.nextCursor ?? undefined : undefined),
    }
  );
}

/** The full board's player count; shares CheerList's query. */
export function CheerPlayerCount({ sort }: { sort: CheerSort }) {
  const { data } = useCheerRoster(sort);
  if (!data) return null;
  const total = data.pages[0]?.total ?? 0;
  return (
    <Text size="sm" c="dimmed" data-testid="cheer-player-count">
      {numberWithCommas(total)} {total === 1 ? 'player' : 'players'}
    </Text>
  );
}

/** Players in board order, with no ranks: `preview` is the event page's short list. */
export function CheerList({ sort, preview }: { sort: CheerSort; preview?: boolean }) {
  const { data, isLoading, fetchNextPage, hasNextPage, isFetchingNextPage } = useCheerRoster(
    sort,
    preview
  );
  // Pages are offsets into a board that can rebuild between fetches: a player can land on two.
  const items = useMemo(() => {
    const seen = new Set<number>();
    return (data?.pages.flatMap((p) => p.items) ?? []).filter(
      (i) => !seen.has(i.userId) && !!seen.add(i.userId)
    );
  }, [data]);

  return (
    <>
      {isLoading ? (
        <div className={preview ? LIST : GRID}>
          {Array.from({ length: preview ? PREVIEW_SIZE : 8 }, (_, i) => (
            <Skeleton key={i} h={preview ? 54 : 360} radius="md" />
          ))}
        </div>
      ) : items.length ? (
        preview ? (
          <ol className={LIST} data-testid="cheer-list">
            {items.map((item) => (
              <CheerRow key={item.userId} item={item} sort={sort} />
            ))}
          </ol>
        ) : (
          <div className={GRID} data-testid="cheer-grid">
            {items.map((item) => (
              <CheerCard key={item.userId} item={item} sort={sort} />
            ))}
          </div>
        )
      ) : (
        <Alert color="gray">
          You&apos;re in. You&apos;ll appear shortly, once you own or have placed an ornament.
        </Alert>
      )}
      {!preview && hasNextPage && (
        <InViewLoader loadFn={fetchNextPage} loadCondition={!isFetchingNextPage}>
          <div className="flex justify-center p-4">
            <Loader size="sm" />
          </div>
        </InViewLoader>
      )}
    </>
  );
}
