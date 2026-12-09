import { createContext, useContext, useMemo } from 'react';
import { constants } from '~/server/common/constants';
import type { TreeCard } from '~/server/events/tree-farm/tree-card';
import { TREE_FARM_TREE_CARDS_MAX } from '~/shared/constants/treefarm2026.constants';
import { canReadEvent } from '~/shared/constants/event-access.constants';
import { chunkIds } from '~/utils/array-helpers';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { trpc } from '~/utils/trpc';
import { TREE_FARM_EVENT } from './tree-farm.types';

/** Exported for tests, which hand a card its tree directly. */
export const TreeCardBatchContext = createContext<Record<number, TreeCard> | null>(null);

/**
 * The dressed card of each shipped tree in a feed. Only the official account ships trees, so only
 * its images are looked up: a feed without one makes no request at all.
 */
export function TreeCardBatchProvider({
  images,
  children,
}: {
  images: { id: number; user: { id: number } }[] | undefined;
  children: React.ReactNode;
}) {
  const imageIds = useMemo(
    () =>
      (images ?? [])
        .filter((image) => image.user.id === constants.system.officialUserId)
        .map((image) => image.id),
    [images]
  );
  // The flag first, so a feed with the event off makes no request at all; getAccess then adds the
  // event's dates and preview, which the flag knows nothing of. useTreeFarmAccess's query, not the
  // hook: tree-farm.data would pull the event page into every feed.
  const flagOn = !!useFeatureFlags().treeFarm2026;
  const { data: access } = trpc.event.getAccess.useQuery(
    { event: TREE_FARM_EVENT },
    { enabled: flagOn && imageIds.length > 0, staleTime: 5 * 60 * 1000 }
  );
  const canRead = !!access && canReadEvent(access);

  // Arrival order, as the sticker and remix batches chunk: an appended page leaves earlier keys alone.
  const chunks = useMemo(
    () => (canRead ? chunkIds(imageIds, TREE_FARM_TREE_CARDS_MAX) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [imageIds.join(','), canRead]
  );
  const queries = trpc.useQueries((t) =>
    chunks.map((chunk) => t.treeFarm.getTreeCards({ imageIds: chunk }, { staleTime: 600_000 }))
  );
  const cards = useMemo(
    () => Object.assign({}, ...queries.map((query) => query.data ?? {})),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queries.map((query) => query.dataUpdatedAt).join(',')]
  ) as Record<number, TreeCard>;

  return <TreeCardBatchContext.Provider value={cards}>{children}</TreeCardBatchContext.Provider>;
}

const NO_IDS: number[] = [];

/** The shipped trees in this feed: their cards draw their ornaments for everyone. */
export function useTreeCardImageIds() {
  const cards = useContext(TreeCardBatchContext);
  return useMemo(() => (cards ? Object.keys(cards).map(Number) : NO_IDS), [cards]);
}

/** The image's dressed tree card, or null when it is not a shipped tree (or not loaded yet). */
export function useTreeCard(imageId: number) {
  return useContext(TreeCardBatchContext)?.[imageId] ?? null;
}
