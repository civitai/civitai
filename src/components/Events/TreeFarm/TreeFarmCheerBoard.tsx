import { Alert, Loader, Paper, SegmentedControl, Text } from '@mantine/core';
import clsx from 'clsx';
import { useMemo, useState } from 'react';
import { openDialog } from '~/components/Dialog/openDialog';
import {
  EventLeaderboard,
  EventLeaderboardSkeleton,
  RankChip,
} from '~/components/Events/Leaderboard/EventLeaderboard';
import { HatArt } from '~/components/Events/ScoredEvent/HatArt';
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
type CheerSort = 'owned' | 'ornaments' | 'trees';

const SORTS: { value: CheerSort; label: string }[] = [
  { value: 'owned', label: 'Ornaments owned' },
  { value: 'ornaments', label: 'Ornaments placed' },
  { value: 'trees', label: 'Trees helped ship' },
];
const PAGE_SIZE = 24;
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

function Who({ item, badge, centered }: { item: CheerItem; badge: boolean; centered?: boolean }) {
  return (
    <div className={clsx('flex min-w-0 items-center gap-2', centered && 'justify-center')}>
      {item.user && (
        <div className="relative shrink-0">
          <UserAvatar user={item.user} avatarSize={40} withDecorations={false} linkToProfile />
          {badge && item.showcase && (
            <div className="absolute -bottom-1 -right-2 size-6" data-testid="cheer-badge">
              <HatArt url={item.showcase.url} width={48} className="!bg-transparent" />
            </div>
          )}
        </div>
      )}
      <Text fw={800} truncate>
        {item.user?.username ?? TREE_FARM_FALLBACK_NAME}
      </Text>
    </div>
  );
}

function CheerCard({
  item,
  sort,
  hero,
  className,
}: {
  item: CheerItem;
  sort: CheerSort;
  /** The podium's first card: its showcase ornament is the hero, not a badge. */
  hero?: boolean;
  className?: string;
}) {
  return (
    <Paper
      withBorder
      radius="md"
      className={clsx('relative overflow-hidden', EVENT_CARD_SURFACE, className)}
      style={{ borderColor: hero ? GLOW : undefined }}
      data-testid="cheer-card"
    >
      <div
        className="h-3"
        style={{ background: `linear-gradient(90deg, ${COLOR}, ${GLOW})` }}
        aria-hidden
      />
      <RankChip rank={item.rank} className="absolute right-3 top-5 z-10" />
      <div className="flex flex-col gap-3 p-3">
        {hero && item.showcase && (
          <HatArt url={item.showcase.url} color={GLOW} width={256} className="!aspect-[5/4]" />
        )}
        <Who item={item} badge={!hero} centered={hero} />
        <Stats item={item} sort={sort} />
        <Shelf item={item} />
      </div>
    </Paper>
  );
}

export function CheerList({ preview }: { preview?: boolean }) {
  const [sort, setSort] = useState<CheerSort>('owned');
  const { data, isLoading, fetchNextPage, hasNextPage, isFetchingNextPage } =
    trpc.treeFarm.getRoster.useInfiniteQuery(
      { sort, limit: preview ? 3 : PAGE_SIZE },
      {
        // An empty page means the server's opt-in read failed: stop rather than page to the cap.
        getNextPageParam: (page) => (page.items.length ? page.nextCursor ?? undefined : undefined),
      }
    );
  // Pages are offsets into a board that can rebuild between fetches: a player can land on two.
  const items = useMemo(() => {
    const seen = new Set<number>();
    return (data?.pages.flatMap((p) => p.items) ?? []).filter(
      (i) => !seen.has(i.userId) && !!seen.add(i.userId)
    );
  }, [data]);
  const total = data?.pages[0]?.total ?? 0;

  return (
    <>
      <SegmentedControl
        value={sort}
        onChange={(v) => setSort(v as CheerSort)}
        data={SORTS}
        size="xs"
        radius="xl"
        className="self-start"
      />
      {!preview && !isLoading && (
        <Text size="sm" c="dimmed">
          {numberWithCommas(total)} {total === 1 ? 'player' : 'players'}
        </Text>
      )}
      {isLoading ? (
        <EventLeaderboardSkeleton podiumHeight={320} restHeight={200} testId="cheer" />
      ) : items.length ? (
        <EventLeaderboard
          items={items}
          getKey={(item) => item.userId}
          testId="cheer"
          renderPodium={(item, i, className) => (
            <CheerCard item={item} sort={sort} hero={i === 0} className={className} />
          )}
          renderRest={(item) => <CheerCard item={item} sort={sort} />}
        />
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
