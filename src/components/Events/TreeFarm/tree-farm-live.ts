import type { QueryClient } from '@tanstack/react-query';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useInView } from '~/hooks/useInView';
import { useQueryClient } from '@tanstack/react-query';
import { getQueryKey } from '@trpc/react-query';
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import type { StickerPlacementBundle } from '~/components/Sticker/placement.util';
import { addPlacementToBundle } from '~/components/Sticker/placement.util';
import {
  useSignalConnection,
  useSignalContext,
  useSignalTopic,
} from '~/components/Signals/SignalsProvider';
import { SignalMessages } from '~/server/common/enums';
import type { TreeFarmHungPush, TreeFarmLinePush } from '~/shared/utils/tree-farm-live';
import { hungPushItems, readHungPush, readLinePush } from '~/shared/utils/tree-farm-live';
import { Flags } from '~/shared/utils/flags';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { trpc } from '~/utils/trpc';
import { TREE_FARM_EVENT } from './tree-farm.types';

// Hangs, ships and new trees reach every viewer with a signals connection over one topic, and are
// applied to the queries the line already holds, so nothing refetches per hang.

// Every viewer gets a ship at once: spread their re-reads of the line over this window.
const LINE_REFETCH_SPREAD_MS = 3_000;
// A ship's trees are added to the shipped list from the cached line at once, so the list's own
// re-read is only a backstop and spreads wider.
const SHIPPED_REFETCH_AFTER_MS = 10_000;
const SHIPPED_REFETCH_SPREAD_MS = 10_000;

let liveSubscribers = 0;
const liveListeners = new Set<() => void>();
const setLiveSubscribers = (delta: number) => {
  liveSubscribers += delta;
  liveListeners.forEach((listener) => listener());
};
const subscribeLive = (listener: () => void) => {
  liveListeners.add(listener);
  return () => void liveListeners.delete(listener);
};

export function useMarkLineLive(topic: string | null | undefined, connected: boolean) {
  useEffect(() => {
    if (!topic || !connected) return;
    setLiveSubscribers(1);
    return () => setLiveSubscribers(-1);
  }, [topic, connected]);
}

/** Whether the line's pushes reach this page, so its polls can slow or stop. */
export function useTreeFarmLineIsLive() {
  return useSyncExternalStore(
    subscribeLive,
    () => liveSubscribers > 0,
    () => false
  );
}

type LineTree = {
  treeId: number;
  ornaments: number;
  status: 'line' | 'full';
  shipsAt: Date | null;
};

// Live surfaces (the line, the goal card, the shipped list) mounted and on screen. The topic and the
// polls pause only while every mounted surface is off screen; with none mounted (a page that
// registers none) nothing pauses.
let surfacesMounted = 0;
let surfacesVisible = 0;
const surfaceListeners = new Set<() => void>();
const bumpSurfaces = (mounted: number, visible: number) => {
  surfacesMounted += mounted;
  surfacesVisible += visible;
  surfaceListeners.forEach((listener) => listener());
};
const subscribeSurfaces = (listener: () => void) => {
  surfaceListeners.add(listener);
  return () => void surfaceListeners.delete(listener);
};

export function useMarkLiveSurface(inView: boolean) {
  useEffect(() => {
    bumpSurfaces(1, 0);
    return () => bumpSurfaces(-1, 0);
  }, []);
  useEffect(() => {
    if (!inView) return;
    bumpSurfaces(0, 1);
    return () => bumpSurfaces(0, -1);
  }, [inView]);
}

/** A ref for a live surface's root. Counts as on screen until the observer says otherwise. */
export function useTreeFarmLiveSurface<T extends HTMLElement = HTMLDivElement>() {
  const { ref, inView } = useInView<T>({ initialInView: true });
  useMarkLiveSurface(inView);
  return ref;
}

/** False only while every mounted live surface is off screen: no topic and no polls then. */
export function useTreeFarmOnScreen() {
  return useSyncExternalStore(
    subscribeSurfaces,
    () => surfacesMounted === 0 || surfacesVisible > 0,
    () => true
  );
}

export function linePollMs({ onScreen, live }: Pick<PollState, 'onScreen' | 'live'>) {
  if (!onScreen) return false;
  // Live, only a backstop: pushes are fire-and-forget, and pulling a tree for moderation sends none.
  if (live) return 60_000;
  // Signed in or out alike: the line moves a tree a few times a minute at most.
  return 30_000;
}
export function goalPollMs({ onScreen, live }: PollState) {
  if (!onScreen) return false;
  return live ? 5 * 60_000 : 60_000;
}
export function milestonePollMs({ onScreen }: Pick<PollState, 'onScreen'>) {
  return onScreen ? 5 * 60_000 : false;
}
type PollState = { onScreen: boolean; live: boolean; signedIn: boolean };

/**
 * A profile card's tree. Pushes reach only a signed-in viewer (a signals token needs a user), so off a
 * live connection it polls: every 15 s signed in, 30 s signed out. This is the line's old cadence,
 * kept when the line itself moved to 30 s for everyone. Live, only a full tree changes without a
 * hang: it ships, and the push's re-read can hit a lagging replica. No tree (none, or shipped), no
 * poll.
 */
export function profileTreePollMs(status: 'line' | 'full' | undefined, poll: PollState) {
  if (!status) return false;
  const ms = poll.signedIn ? 15_000 : 30_000;
  if (status === 'full') return ms;
  return poll.live || !poll.onScreen ? false : ms;
}

/** Re-reads once when a surface comes back on screen, since its polls were paused. */
export function useRefetchOnScreen(refetch: () => unknown) {
  const onScreen = useTreeFarmOnScreen();
  const was = useRef(onScreen);
  useEffect(() => {
    if (onScreen && !was.current) refetch();
    was.current = onScreen;
  }, [onScreen, refetch]);
}

/**
 * A signed-out list read is cached for up to 90 s (60 s max-age plus 30 s stale), so a re-read at
 * the rise can return the list from before the ship; the second one is past that window.
 */
export const SHIPPED_POLL_REREAD_AGAIN_MS = 95_000;

/**
 * Re-reads the shipped list when the polled count rises and no push reaches the page: signals
 * connect for signed-in viewers only, so a signed-out list would otherwise never gain a tree.
 * `treesShipped` is null until the line has loaded.
 */
export function useRereadShippedOnCountRise(treesShipped: number | null, reread: () => unknown) {
  const live = useTreeFarmLineIsLive();
  const was = useRef(treesShipped);
  const again = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => {
    const rose = was.current !== null && treesShipped !== null && treesShipped > was.current;
    was.current = treesShipped;
    if (live || !rose) return;
    reread();
    clearTimeout(again.current);
    again.current = setTimeout(reread, SHIPPED_POLL_REREAD_AGAIN_MS);
  }, [treesShipped, live, reread]);
  useEffect(() => () => clearTimeout(again.current), []);
}

/** A shipped tree as the shipped list draws it, with the level the hook filters it by. */
export type PushedShippedTree = { id: number; url: string; number: number; nsfwLevel: number };

type LineTreeImage =
  | { viewable: false; id: number }
  | { viewable: true; withinViewerLevel: boolean; id: number; url: string; nsfwLevel: number };

// Shipped trees taken from a push, newest first, until the shipped list's re-read has them.
let pushedShipped: PushedShippedTree[] = [];
const shippedListeners = new Set<() => void>();
const setPushedShipped = (next: PushedShippedTree[]) => {
  pushedShipped = next;
  shippedListeners.forEach((listener) => listener());
};
const subscribeShipped = (listener: () => void) => {
  shippedListeners.add(listener);
  return () => void shippedListeners.delete(listener);
};
const NO_SHIPPED: PushedShippedTree[] = [];
export const getPushedShippedTrees = () => pushedShipped;

/** Trees a push shipped that the shipped list may not have read yet. */
export function usePushedShippedTrees() {
  return useSyncExternalStore(subscribeShipped, getPushedShippedTrees, () => NO_SHIPPED);
}

const cachedLine = (queryClient: QueryClient, browsingLevel: number) =>
  queryClient.getQueryData<{
    trees: (LineTree & { number: number; image: LineTreeImage | null })[];
  }>(getQueryKey(trpc.treeFarm.getLine, { browsingLevel }, 'query'));

/**
 * Adds the pushed trees found on the cached line at the viewer's level, skipping any whose image the
 * server masked for this viewer. True when every tree was found on the line, so the shipped list
 * need not be re-read at once.
 */
export function addShippedFromLine(
  queryClient: QueryClient,
  treeIds: number[],
  browsingLevel: number
) {
  const line = cachedLine(queryClient, browsingLevel);
  const added: PushedShippedTree[] = [];
  let found = 0;
  for (const treeId of treeIds) {
    const tree = line?.trees.find((t) => t.treeId === treeId);
    if (!tree) continue;
    found++;
    const image = tree.image;
    if (image?.viewable && image.withinViewerLevel && !pushedShipped.some((t) => t.id === image.id))
      added.push({ id: image.id, url: image.url, number: tree.number, nsfwLevel: image.nsfwLevel });
  }
  if (added.length) setPushedShipped([...added, ...pushedShipped]);
  return found === treeIds.length;
}

/**
 * The pushed trees that were on the cached line, with their numbers. A push also lists private trees,
 * which the line never has.
 */
export function shippedLineTrees(
  queryClient: QueryClient,
  treeIds: number[],
  browsingLevel: number
) {
  const trees = cachedLine(queryClient, browsingLevel)?.trees ?? [];
  return trees
    .filter((t) => treeIds.includes(t.treeId))
    .map(({ treeId, number }) => ({ treeId, number }));
}

// Line trees a push shipped, faded until the line's re-read drops them. Never cleared: a shipped
// tree does not come back to the line.
let leavingTrees = new Set<number>();
const leavingListeners = new Set<() => void>();
const subscribeLeaving = (listener: () => void) => {
  leavingListeners.add(listener);
  return () => void leavingListeners.delete(listener);
};

export function markTreesLeaving(treeIds: number[]) {
  leavingTrees = new Set([...leavingTrees, ...treeIds]);
  leavingListeners.forEach((listener) => listener());
}

export function useTreeLeaving(treeId: number) {
  return useSyncExternalStore(
    subscribeLeaving,
    () => leavingTrees.has(treeId),
    () => false
  );
}

/**
 * The pushed trees the shipped list draws above its feed: not yet in the feed, not hidden, and within
 * the viewer's level now, which they can lower after the push.
 */
export function pushedShippedToShow(
  pushed: PushedShippedTree[],
  {
    images,
    hiddenImages,
    browsingLevel,
  }: { images: { id: number }[]; hiddenImages: Map<number, boolean>; browsingLevel: number }
) {
  const read = new Set(images.map((image) => image.id));
  return pushed
    .filter(
      (tree) =>
        !read.has(tree.id) &&
        !hiddenImages.get(tree.id) &&
        Flags.intersects(tree.nsfwLevel, browsingLevel)
    )
    .map(({ id, url, number }) => ({ id, url, number }));
}

/** Forgets pushed trees once the shipped list's re-read has landed. */
export function dropPushedShipped(imageIds: number[]) {
  const next = pushedShipped.filter((t) => !imageIds.includes(t.id));
  if (next.length !== pushedShipped.length) setPushedShipped(next);
}

/**
 * The line with the hang's count, fill and ship time on its tree; the same object if the tree is not
 * on this line (a pulled tree, which the line read leaves off) or a fresher read already has it.
 */
export function applyHungToLine<T extends { trees: LineTree[] }>(
  line: T | undefined,
  push: TreeFarmHungPush
): T | undefined {
  const tree = line?.trees.find((t) => t.treeId === push.treeId);
  if (!line || !tree || tree.ornaments >= push.ornaments) return line;
  return {
    ...line,
    trees: line.trees.map((t) =>
      t.treeId === push.treeId
        ? {
            ...t,
            ornaments: push.ornaments,
            ...(push.full
              ? { status: 'full' as const, shipsAt: push.shipsAt ? new Date(push.shipsAt) : null }
              : {}),
          }
        : t
    ),
  };
}

const lineHasTree = (line: unknown, treeId: number) =>
  !!(line as { trees?: LineTree[] } | undefined)?.trees?.some((t) => t.treeId === treeId);

type ProfileTreeRead = { tree: LineTree } | null | undefined;

/** The profile read with the hang on its tree; the same object if it is not that tree's. */
function applyHungToProfile<T extends ProfileTreeRead>(read: T, push: TreeFarmHungPush): T {
  if (!read) return read;
  const tree = applyHungToLine({ trees: [read.tree] }, push)?.trees[0];
  return tree && tree !== read.tree ? { ...read, tree } : read;
}

/**
 * Applies a hung push to the cached line, profile tree and tree placements, and returns it, or null
 * when it is not this event's or not on a tree any cached line or profile tree shows. Any hang by the viewer calls
 * `refreshMine`, since a second tab never ran the mutation that marks the ornament as used today.
 */
export function applyHungPush(
  queryClient: QueryClient,
  raw: unknown,
  { viewerId, refreshMine }: { viewerId: number | undefined; refreshMine: () => void }
): TreeFarmHungPush | null {
  const push = readHungPush(raw, TREE_FARM_EVENT);
  if (!push) return null;
  if (viewerId != null && push.placement.placerId === viewerId) refreshMine();
  const lineKey = getQueryKey(trpc.treeFarm.getLine);
  const profileKey = getQueryKey(trpc.treeFarm.getProfileTree);
  const onLine = queryClient
    .getQueriesData({ queryKey: lineKey, exact: false })
    .some(([, line]) => lineHasTree(line, push.treeId));
  const onProfile = queryClient
    .getQueriesData<ProfileTreeRead>({ queryKey: profileKey, exact: false })
    .some(([, read]) => read?.tree.treeId === push.treeId);
  if (!onLine && !onProfile) return null;

  queryClient.setQueriesData(
    { queryKey: lineKey, exact: false },
    (line: { trees: LineTree[] } | undefined) => applyHungToLine(line, push)
  );
  queryClient.setQueriesData({ queryKey: profileKey, exact: false }, (read: ProfileTreeRead) =>
    applyHungToProfile(read, push)
  );
  for (const query of queryClient
    .getQueryCache()
    .findAll({ queryKey: getQueryKey(trpc.placement.getStickerPlacementsAndCounts) })) {
    const input = (query.queryKey[1] as { input?: { imageIds?: unknown } } | undefined)?.input;
    const next = addPlacementToBundle(
      query.state.data as StickerPlacementBundle | undefined,
      input?.imageIds,
      push.placement
    );
    if (next) queryClient.setQueryData(query.queryKey, next);
  }
  return push;
}

/** Puts a pushed count on every cached line; never lowers a count a fresher read has. */
export function applyShippedCount(queryClient: QueryClient, treesShipped: number) {
  queryClient.setQueriesData(
    { queryKey: getQueryKey(trpc.treeFarm.getLine), exact: false },
    (line: { treesShipped: number } | undefined) =>
      line && line.treesShipped < treesShipped ? { ...line, treesShipped } : line
  );
}

/**
 * applyHungPush for each hang in a push, single or batched; returns the ones applied. `refreshMine`
 * runs at most once per push.
 */
export function applyHungPushes(
  queryClient: QueryClient,
  raw: unknown,
  { viewerId, refreshMine }: { viewerId: number | undefined; refreshMine: () => void }
): TreeFarmHungPush[] {
  let mine = false;
  const applied = hungPushItems(raw, TREE_FARM_EVENT).flatMap(
    (item) => applyHungPush(queryClient, item, { viewerId, refreshMine: () => (mine = true) }) ?? []
  );
  if (mine) refreshMine();
  return applied;
}

/**
 * After a ship or a stage: re-reads the line's trees, and the goal and the viewer's milestones only
 * when a rung opened (the goal's count is taken from the line).
 */
export function refreshAfterLinePush(
  queryClient: QueryClient,
  { rungOpened, shipped }: { rungOpened: boolean; shipped: number[] | null }
) {
  const queries = rungOpened
    ? [trpc.treeFarm.getLine, trpc.treeFarm.getGoal, trpc.treeFarm.getMyMilestones]
    : [trpc.treeFarm.getLine];
  for (const query of queries) void queryClient.invalidateQueries({ queryKey: getQueryKey(query) });
  // Private trees ship in the line's job, but a profile card reads its tree on its own.
  void queryClient.invalidateQueries({
    queryKey: getQueryKey(trpc.treeFarm.getProfileTree),
    predicate: ({ state }) => {
      const treeId = (state.data as ProfileTreeRead)?.tree.treeId;
      return treeId != null && (shipped === null || shipped.includes(treeId));
    },
  });
}

/**
 * Re-reads the shipped list, then forgets the pushed trees it held before, even when the re-read
 * failed, so a pushed tree never outlives one backstop. The first ship creates the list's
 * collection, so with none cached yet its id is re-read.
 */
export async function refreshShippedList(queryClient: QueryClient) {
  const pending = pushedShipped.map((t) => t.id);
  const shipped = queryClient.getQueryData<{ collectionId: number | null }>(
    getQueryKey(trpc.treeFarm.getShipped, undefined, 'query')
  );
  await queryClient.invalidateQueries({
    queryKey: shipped?.collectionId
      ? getQueryKey(trpc.image.getInfinite, { collectionId: shipped.collectionId })
      : getQueryKey(trpc.treeFarm.getShipped),
  });
  dropPushedShipped(pending);
}

type TreesPerHour = { hour: string; shipped: number }[];

/**
 * Adds `count` ships to `hour` ("2026-12-09T19", UTC), appending it when the series ends earlier. An
 * empty series stays empty: before the start the server counts no ship.
 */
export function addShipsToHour(series: TreesPerHour, hour: string, count: number): TreesPerHour {
  const last = series[series.length - 1];
  if (!last || last.hour > hour) return series;
  if (last.hour === hour) return [...series.slice(0, -1), { hour, shipped: last.shipped + count }];
  return [...series, { hour, shipped: count }];
}

function applyShipsToPerHour(queryClient: QueryClient, count: number) {
  const hour = new Date().toISOString().slice(0, 13);
  queryClient.setQueriesData(
    { queryKey: getQueryKey(trpc.treeFarm.getTreesPerHour), exact: false },
    (series: TreesPerHour | undefined) => series && addShipsToHour(series, hour, count)
  );
}

/**
 * Applies a line push: its count and shipped trees now, the re-reads it asks for spread over time.
 * Returns it, or null when it is not this event's.
 */
export function applyLinePush(queryClient: QueryClient, raw: unknown, browsingLevel: number) {
  const push = readLinePush(raw, TREE_FARM_EVENT);
  if (!push) return null;
  if (push.treesShipped !== null) applyShippedCount(queryClient, push.treesShipped);
  if (push.shipped?.length) applyShipsToPerHour(queryClient, push.shipped.length);
  // Before the line's re-read drops the shipped trees from the cache.
  const added =
    !!push.shipped?.length && addShippedFromLine(queryClient, push.shipped, browsingLevel);
  setTimeout(() => refreshAfterLinePush(queryClient, push), Math.random() * LINE_REFETCH_SPREAD_MS);
  // A stage or a rung changes nothing in the shipped list; null asks for a re-read.
  if (push.shipped === null || push.shipped.length)
    setTimeout(
      () => void refreshShippedList(queryClient),
      added
        ? SHIPPED_REFETCH_AFTER_MS + Math.random() * SHIPPED_REFETCH_SPREAD_MS
        : Math.random() * LINE_REFETCH_SPREAD_MS
    );
  return push;
}

/**
 * Mount once on the line, with the line's `liveTopic`. Keeps the line, its shipped count and the
 * ornaments on its trees live. `onHung` sees a hang after it is applied to the cached line and
 * placements (e.g. to animate a new ornament); `onLine` fires when the line's re-read is scheduled,
 * not after it lands. A hang on a tree this line does not show is dropped before `onHung`.
 */
export function useTreeFarmLive({
  topic,
  onHung,
  onLine,
}: {
  topic: string | null | undefined;
  onHung?: (push: TreeFarmHungPush) => void;
  onLine?: (push: TreeFarmLinePush) => void;
}) {
  const queryClient = useQueryClient();
  const viewerId = useCurrentUser()?.id;
  const browsingLevel = useBrowsingLevelDebounced();
  // Latest callbacks without re-registering the signal handlers on every render.
  const callbacks = useRef({ onHung, onLine });
  callbacks.current = { onHung, onLine };

  const liveTopic = useTreeFarmOnScreen() ? topic : null;
  // Hangs pushed while unsubscribed never reached the cached ornaments.
  useRefetchOnScreen(
    useCallback(
      () =>
        queryClient.invalidateQueries({
          queryKey: getQueryKey(trpc.placement.getStickerPlacementsAndCounts),
        }),
      [queryClient]
    )
  );
  useSignalTopic((liveTopic ?? undefined) as Parameters<typeof useSignalTopic>[0]);
  useMarkLineLive(liveTopic, useSignalContext().connected);

  const handleHung = useCallback(
    (raw: unknown) => {
      const pushes = applyHungPushes(queryClient, raw, {
        viewerId,
        refreshMine: () => {
          void queryClient.invalidateQueries({ queryKey: getQueryKey(trpc.treeFarm.getMine) });
          void queryClient.invalidateQueries({
            queryKey: getQueryKey(trpc.treeFarm.getReadyCount),
          });
        },
      });
      for (const push of pushes) callbacks.current.onHung?.(push);
    },
    [queryClient, viewerId]
  );

  const handleLine = useCallback(
    (raw: unknown) => {
      const push = applyLinePush(queryClient, raw, browsingLevel);
      if (push) callbacks.current.onLine?.(push);
    },
    [queryClient, browsingLevel]
  );

  useSignalConnection(SignalMessages.TreeFarmHung, handleHung);
  useSignalConnection(SignalMessages.TreeFarmLine, handleLine);
}
