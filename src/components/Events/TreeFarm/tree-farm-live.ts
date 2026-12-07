import type { QueryClient } from '@tanstack/react-query';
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
import { readHungPush, readLinePush } from '~/shared/utils/tree-farm-live';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { trpc } from '~/utils/trpc';
import { TREE_FARM_EVENT } from './tree-farm.types';

// Hangs, ships and new trees reach every viewer with a signals connection over one topic, and are
// applied to the queries the line already holds, so nothing refetches per hang. While a
// useTreeFarmLive is subscribed over a live connection (useTreeFarmLineIsLive) the line's poll slows
// to a backstop and the goal's stops; anywhere else (signed out, signals down, a surface that never
// mounts it) both keep polling.

// Every viewer gets a ship at once: spread their re-reads of the line over this window.
const LINE_REFETCH_SPREAD_MS = 3_000;

// How many useTreeFarmLive are subscribed to a line topic over a live connection.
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

/** Counts this caller as live while it has a topic and a live connection. */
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

/**
 * Applies a hung push to the cached line and tree placements, and returns it, or null when it is
 * not this event's or not on a tree any cached line shows. Any hang by the viewer calls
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
  const onLine = queryClient
    .getQueriesData({ queryKey: lineKey, exact: false })
    .some(([, line]) => lineHasTree(line, push.treeId));
  if (!onLine) return null;

  queryClient.setQueriesData(
    { queryKey: lineKey, exact: false },
    (line: { trees: LineTree[] } | undefined) => applyHungToLine(line, push)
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
 * After a ship or a stage: re-reads the line's trees and the shipped list, and the goal and the
 * viewer's milestones only when a rung opened (the goal's count is taken from the line). The first
 * ship creates the list's collection, so with none cached yet its id is re-read.
 */
export function refreshAfterLinePush(
  queryClient: QueryClient,
  { rungOpened }: { rungOpened: boolean }
) {
  const queries = rungOpened
    ? [trpc.treeFarm.getLine, trpc.treeFarm.getGoal, trpc.treeFarm.getMyMilestones]
    : [trpc.treeFarm.getLine];
  for (const query of queries) void queryClient.invalidateQueries({ queryKey: getQueryKey(query) });
  const shipped = queryClient.getQueryData<{ collectionId: number | null }>(
    getQueryKey(trpc.treeFarm.getShipped, undefined, 'query')
  );
  void queryClient.invalidateQueries({
    queryKey: shipped?.collectionId
      ? getQueryKey(trpc.image.getInfinite, { collectionId: shipped.collectionId })
      : getQueryKey(trpc.treeFarm.getShipped),
  });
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
  // Latest callbacks without re-registering the signal handlers on every render.
  const callbacks = useRef({ onHung, onLine });
  callbacks.current = { onHung, onLine };

  useSignalTopic((topic ?? undefined) as Parameters<typeof useSignalTopic>[0]);
  useMarkLineLive(topic, useSignalContext().connected);

  const handleHung = useCallback(
    (raw: unknown) => {
      const push = applyHungPush(queryClient, raw, {
        viewerId,
        refreshMine: () =>
          void queryClient.invalidateQueries({ queryKey: getQueryKey(trpc.treeFarm.getMine) }),
      });
      if (push) callbacks.current.onHung?.(push);
    },
    [queryClient, viewerId]
  );

  const handleLine = useCallback(
    (raw: unknown) => {
      const push = readLinePush(raw, TREE_FARM_EVENT);
      if (!push) return;
      if (push.treesShipped !== null) applyShippedCount(queryClient, push.treesShipped);
      setTimeout(
        () => refreshAfterLinePush(queryClient, push),
        Math.random() * LINE_REFETCH_SPREAD_MS
      );
      callbacks.current.onLine?.(push);
    },
    [queryClient]
  );

  useSignalConnection(SignalMessages.TreeFarmHung, handleHung);
  useSignalConnection(SignalMessages.TreeFarmLine, handleLine);
}
