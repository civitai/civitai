import { createContext, useContext, useMemo } from 'react';
import type { TreeCard } from '~/server/events/tree-farm/tree-card';
import { TREE_FARM_TREE_CARDS_MAX } from '~/shared/constants/treefarm2026.constants';
import { canReadEvent } from '~/shared/constants/event-access.constants';
import { chunkIds } from '~/utils/array-helpers';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { trpc } from '~/utils/trpc';
import { TREE_FARM_EVENT } from './tree-farm.types';
import { isLineTreeOwner } from './tree-farm.utils';

// Not useTreeFarmAccess: tree-farm.data would pull the event page into every feed.
function useTreeCardsReadable(enabled: boolean) {
  const flagOn = !!useFeatureFlags().treeFarm2026;
  const { data: access } = trpc.event.getAccess.useQuery(
    { event: TREE_FARM_EVENT },
    { enabled: flagOn && enabled, staleTime: 5 * 60 * 1000 }
  );
  return !!access && canReadEvent(access);
}

/** Exported for tests, which hand a card its tree directly. */
export const TreeCardBatchContext = createContext<Record<number, TreeCard> | null>(null);

/**
 * The dressed card of each shipped line tree in a feed. Those are the official account's images, so
 * only its images are looked up: a feed without one makes no request at all. A shipped private tree
 * belongs to its sponsor and keeps the ordinary card.
 */
export function TreeCardBatchProvider({
  images,
  children,
}: {
  images: { id: number; user?: { id: number } | null }[] | undefined;
  children: React.ReactNode;
}) {
  const imageIds = useMemo(
    () =>
      (images ?? []).filter((image) => isLineTreeOwner(image.user?.id)).map((image) => image.id),
    [images]
  );
  const canRead = useTreeCardsReadable(imageIds.length > 0);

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

/**
 * Whether one of the official account's images is a shipped line tree, for a view outside a feed
 * (the image page). Its ornaments are drawn for everyone there too, as on its feed card.
 */
export function useIsShippedLineTree(imageId: number) {
  const canRead = useTreeCardsReadable(true);
  const { data } = trpc.treeFarm.getTreeCards.useQuery(
    { imageIds: [imageId] },
    { enabled: canRead, staleTime: 600_000 }
  );
  return !!data?.[imageId];
}
