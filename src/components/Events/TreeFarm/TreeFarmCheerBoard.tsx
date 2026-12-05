import { Alert, Loader, Paper, SegmentedControl, Switch, Text } from '@mantine/core';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { useMemo, useState } from 'react';
import { dialogStore } from '~/components/Dialog/dialogStore';
import {
  EventLeaderboard,
  EventLeaderboardSkeleton,
  RankChip,
} from '~/components/Events/Leaderboard/EventLeaderboard';
import { HatArt } from '~/components/Events/ScoredEvent/HatArt';
import RosterHatsModal from '~/components/Events/ScoredEvent/roster/RosterHatsModal';
import { slotPlan } from '~/components/Events/ScoredEvent/roster/roster-cards.utils';
import { EVENT_CARD_SURFACE } from '~/components/Events/ScoredEvent/scored-event.utils';
import { ShowcaseHatButton } from '~/components/Events/ScoredEvent/ShowcaseHatPicker';
import { InViewLoader } from '~/components/InView/InViewLoader';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import type { RouterOutput } from '~/types/router';
import { numberWithCommas } from '~/utils/number-helpers';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { TREE_FARM_EVENT } from './tree-farm.types';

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
const FALLBACK_NAME = 'A tree farmer';

function useSetCheerOptIn() {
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

function CheerOptIn() {
  const { data: status } = trpc.treeFarm.getMyRosterOptIn.useQuery();
  const { mutate, isPending } = useSetCheerOptIn();
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex flex-col gap-1">
        <Switch
          label="Show me on the Cheer Board"
          description="Your avatar, username, ornaments and counts. Off by default."
          checked={status?.optedIn ?? false}
          disabled={!status || isPending}
          onChange={(e) => mutate({ optIn: e.currentTarget.checked })}
          data-testid="cheer-opt-in"
        />
        {status?.optedIn && (
          <Text size="xs" c="dimmed">
            You&apos;re in. You&apos;ll appear shortly, once you own or have placed an ornament.
          </Text>
        )}
      </div>
      <ShowcaseHatButton event={TREE_FARM_EVENT} color="red" />
    </div>
  );
}

function openShelf(item: CheerItem) {
  dialogStore.trigger({
    component: RosterHatsModal,
    props: {
      username: item.user?.username ?? FALLBACK_NAME,
      hats: item.shelf.map((o) => ({ ...o, worn: false })),
      glow: GLOW,
      noun: 'ornaments',
    },
  });
}

function Stat({ label, active, value }: { label: string; active: boolean; value: number }) {
  return (
    <div
      className="flex min-w-0 flex-col items-center gap-0.5 py-1.5"
      data-active={active || undefined}
    >
      <span
        className="text-base font-extrabold tabular-nums leading-5"
        style={active ? { boxShadow: `inset 0 -2px 0 ${COLOR}` } : undefined}
      >
        {numberWithCommas(value)}
      </span>
      <Text size="10px" c="dimmed" tt="uppercase" fw={700} lts={0.4}>
        {label}
      </Text>
    </div>
  );
}

function Stats({ item, sort }: { item: CheerItem; sort: CheerSort }) {
  return (
    <div className="grid grid-cols-3 rounded-md bg-gray-1 dark:bg-dark-8" data-testid="cheer-stats">
      <Stat label="owned" active={sort === 'owned'} value={item.owned} />
      <Stat label="placed" active={sort === 'ornaments'} value={item.ornaments} />
      <Stat
        label={item.trees === 1 ? 'tree' : 'trees'}
        active={sort === 'trees'}
        value={item.trees}
      />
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

/** The avatar with the showcase ornament as a badge on its corner. A plain avatar without one. */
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
        {item.user?.username ?? FALLBACK_NAME}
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
      <RankChip rank={item.rank} className="absolute right-3 top-5" />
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

/**
 * The Tree Farm Cheer Board: every player who chose to be listed, ranked by ornaments owned,
 * ornaments placed or trees helped ship. The birthday team roster, without teams. The competitive
 * part is optional: a viewer sees the board only once they have opted in themselves.
 */
export function TreeFarmCheerBoard({ header }: { header?: ReactNode }) {
  const currentUser = useCurrentUser();
  const { data: status } = trpc.treeFarm.getMyRosterOptIn.useQuery(undefined, {
    enabled: !!currentUser,
  });

  return (
    <div className="flex flex-col gap-4 @container">
      {header}
      <div className="flex flex-col gap-1">
        <h1 className="m-0 text-3xl font-extrabold">Cheer Board</h1>
        <Text c="dimmed">Players who chose to show their ornaments.</Text>
      </div>
      {currentUser && <CheerOptIn />}
      {status?.optedIn ? (
        <CheerList />
      ) : (
        <Alert color="gray" data-testid="cheer-locked">
          {currentUser
            ? 'Turn on \u201cShow me on the Cheer Board\u201d to see everyone who joined in.'
            : 'Sign in and turn on \u201cShow me on the Cheer Board\u201d to see everyone who joined in.'}
        </Alert>
      )}
    </div>
  );
}

function CheerList() {
  const [sort, setSort] = useState<CheerSort>('owned');
  const { data, isLoading, fetchNextPage, hasNextPage, isFetchingNextPage } =
    trpc.treeFarm.getRoster.useInfiniteQuery(
      { sort, limit: PAGE_SIZE },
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
      {!isLoading && (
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
      {hasNextPage && (
        <InViewLoader loadFn={fetchNextPage} loadCondition={!isFetchingNextPage}>
          <div className="flex justify-center p-4">
            <Loader size="sm" />
          </div>
        </InViewLoader>
      )}
    </>
  );
}
