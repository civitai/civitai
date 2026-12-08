import type { QueryClient } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { getQueryKey } from '@trpc/react-query';
import { useCallback, useRef } from 'react';
import type { StickerPlacementBundle } from '~/components/Sticker/placement.util';
import { addPlacementToBundle } from '~/components/Sticker/placement.util';
import { useSignalConnection, useSignalTopic } from '~/components/Signals/SignalsProvider';
import { SignalMessages } from '~/server/common/enums';
import type { TreeFarmHungPush, TreeFarmLinePush } from '~/shared/utils/tree-farm-live';
import { hungPushItems, readHungPush, readLinePush } from '~/shared/utils/tree-farm-live';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { trpc } from '~/utils/trpc';
import { TREE_FARM_EVENT } from './tree-farm.types';

// Hangs, ships and new trees reach everyone signed in on the line over one signals topic, and are
// applied to the queries the line already holds, so nothing refetches per hang. Signed-out viewers
// have no signals connection and keep the line's poll.

// Every viewer gets a ship at once: spread their re-reads of the line over this window.
const LINE_REFETCH_SPREAD_MS = 3_000;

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
 * After a ship or a stage: re-reads the line (which carries the live shipped count) and the shipped
 * list. The first ship creates the list's collection, so with none cached yet its id is re-read.
 */
export function refreshAfterLinePush(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: getQueryKey(trpc.treeFarm.getLine) });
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
 * Mount once on the line, with the line's `liveTopic`. Keeps the line and the ornaments on its trees
 * live for signed-in viewers. `onHung` sees a hang after it is applied to the cached line and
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
  const utils = trpc.useUtils();
  const viewerId = useCurrentUser()?.id;
  // Latest callbacks without re-registering the signal handlers on every render.
  const callbacks = useRef({ onHung, onLine });
  callbacks.current = { onHung, onLine };

  useSignalTopic((topic ?? undefined) as Parameters<typeof useSignalTopic>[0]);

  const handleHung = useCallback(
    (raw: unknown) => {
      const pushes = applyHungPushes(queryClient, raw, {
        viewerId,
        refreshMine: () => void utils.treeFarm.getMine.invalidate(),
      });
      for (const push of pushes) callbacks.current.onHung?.(push);
    },
    [queryClient, utils, viewerId]
  );

  const handleLine = useCallback(
    (raw: unknown) => {
      const push = readLinePush(raw, TREE_FARM_EVENT);
      if (!push) return;
      setTimeout(() => refreshAfterLinePush(queryClient), Math.random() * LINE_REFETCH_SPREAD_MS);
      callbacks.current.onLine?.(push);
    },
    [queryClient]
  );

  useSignalConnection(SignalMessages.TreeFarmHung, handleHung);
  useSignalConnection(SignalMessages.TreeFarmLine, handleLine);
}
