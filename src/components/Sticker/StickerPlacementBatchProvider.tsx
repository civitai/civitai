import { isEqual } from 'lodash-es';
import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import type { StickerTreatmentKey } from '~/components/Sticker/treatments/sticker-treatments';
import { useStickerTreatment } from '~/components/Sticker/treatments/useStickerTreatment';
import type { PlacedSticker, StickerPlacementBundle } from '~/components/Sticker/placement.util';
import { groupPlacementsByImage, resolveStickerCounts } from '~/components/Sticker/placement.util';
import type { ResolvedSticker } from '~/components/Sticker/sticker.util';
import { useStickerCosmetics } from '~/components/Sticker/sticker.util';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useIsomorphicLayoutEffect } from '~/hooks/useIsomorphicLayoutEffect';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { stickersRevealed, useStickerRevealStore } from '~/store/sticker-reveal.store';
import { chunkIds } from '~/utils/array-helpers';
import { trpc } from '~/utils/trpc';

/** Matches the `imageIds` cap on `getStickerPlacementsSchema`, which both calls take. */
const PLACEMENT_FETCH_CHUNK = 100;

type StickerPlacementBatch = {
  counts: Record<number, number>;
  byImage: Map<number, PlacedSticker[]>;
  sticker: Map<number, ResolvedSticker>;
  treatment: StickerTreatmentKey;
  /** Ids whose chunk has nothing yet, as when a page lands and the partial last chunk refetches. */
  loading: Set<number>;
};

const StickerPlacementBatchContext = createContext<BatchStore | null>(null);

/**
 * Placement data for a whole surface, fetched once for the ids on it.
 *
 * The alternative — placement riding along in the feed payload — would mean
 * joining into `getInfiniteImages`, which is the hottest path in the product and
 * edge-cached for anonymous users. It is not needed: the count query already
 * takes an array, so a feed pays one lookup per 100 cards instead of one per
 * card. tRPC request batching is behind a flag that is off by default, so a
 * per-card query really is a per-card HTTP request.
 *
 * **Chunked in arrival order, not sorted.** Sorting looks tidier and is wrong
 * here: a feed appends *older* (lower) ids as you scroll, so a sorted list
 * reshuffles every chunk boundary on every page and refetches the entire feed's
 * worth of placements each time. Arrival order means an earlier chunk's key
 * never changes once it is full.
 */
export function StickerPlacementBatchProvider({
  imageIds,
  children,
  alwaysFetch,
  alwaysFetchIds,
}: {
  imageIds: number[];
  children: React.ReactNode;
  /**
   * Fetch even when the viewer has stickers hidden and is logged out.
   *
   * 🔴 THE FETCH GATE IS SEPARATE FROM THE DRAW GATE, and a host that overrides
   * only the second one gets nothing. A surface whose subject IS the stickers
   * has to say so here too, or an anonymous visitor renders a page of images
   * with no stickers on them and no error anywhere.
   */
  alwaysFetch?: boolean;
  /**
   * Images whose placements are fetched whatever the viewer: a shipped tree's card draws its
   * ornaments for everyone. Only these: the rest of the surface keeps the counts-only call.
   */
  alwaysFetchIds?: number[];
}) {
  const features = useFeatureFlags();
  const currentUser = useCurrentUser();
  const revealed = useStickerRevealStore(stickersRevealed);

  const enabled = !!features.stickers && !!features.stickerPlacement;

  const chunks = useMemo(
    () => (enabled ? chunkIds(imageIds, PLACEMENT_FETCH_CHUNK) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [imageIds.join(','), enabled]
  );

  // Same rule as the detail view: a signed-in viewer always fetches, because a
  // pending placement is one they either paid for or are being asked to answer,
  // and neither is discoverable from the count (which is approved-only).
  const wantPlacements = enabled && (revealed || !!currentUser || !!alwaysFetch);

  // ONE call per chunk wherever placements are wanted: the combined call carries
  // the counts too. The count-only call is for the one case that wants nothing
  // else — an anonymous viewer with stickers hidden — and stays the
  // edge-cacheable request it always was. Before this, a signed-in viewer paid
  // for both calls on every chunk of every surface.
  const countQueries = trpc.useQueries((t) =>
    chunks.map((chunk) =>
      t.placement.getStickerPlacementCounts(
        { imageIds: chunk },
        { staleTime: 60_000, enabled: !wantPlacements }
      )
    )
  );

  const combinedQueries = trpc.useQueries((t) =>
    chunks.map((chunk) =>
      t.placement.getStickerPlacementsAndCounts(
        { imageIds: chunk },
        { staleTime: 60_000, enabled: wantPlacements }
      )
    )
  );

  // Already in the combined call when the viewer wants every image's placements.
  const forcedChunks = useMemo(
    () =>
      enabled && !wantPlacements && alwaysFetchIds?.length
        ? chunkIds(alwaysFetchIds, PLACEMENT_FETCH_CHUNK)
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [alwaysFetchIds?.join(','), enabled, wantPlacements]
  );
  const forcedQueries = trpc.useQueries((t) =>
    forcedChunks.map((chunk) =>
      t.placement.getStickerPlacementsAndCounts({ imageIds: chunk }, { staleTime: 60_000 })
    )
  );
  const forcedStamps = forcedQueries.map((query) => query.dataUpdatedAt).join(',');

  // Change stamps rather than the query arrays, which are new on every render.
  const countStamps = countQueries.map((query) => query.dataUpdatedAt).join(',');
  const combinedStamps = combinedQueries.map((query) => query.dataUpdatedAt).join(',');

  const counts = useMemo(
    () =>
      Object.assign(
        {},
        ...chunks.map(
          (_, index) =>
            resolveStickerCounts({
              wantPlacements,
              combined: {
                data: (combinedQueries[index]?.data as StickerPlacementBundle | undefined)?.counts,
                isLoading: !!combinedQueries[index]?.isLoading,
                isError: !!combinedQueries[index]?.isError,
              },
              countsOnly: {
                data: countQueries[index]?.data,
                isLoading: !!countQueries[index]?.isLoading,
                isError: !!countQueries[index]?.isError,
              },
            }).counts
        )
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [wantPlacements, countStamps, combinedStamps]
  ) as Record<number, number>;

  const byImage = useMemo(
    () =>
      groupPlacementsByImage(
        [...combinedQueries, ...forcedQueries].flatMap(
          (query) => (query.data as StickerPlacementBundle | undefined)?.placements ?? []
        )
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [combinedStamps, forcedStamps]
  );

  // Resolved here rather than per card. `useStickerCosmetics` chunks at 100 ids,
  // so a whole surface's artwork is a handful of requests — where a card
  // resolving its own is a request per distinct sticker set, which is a request
  // per card as soon as stickers vary. Batching the placements and then paying
  // per card for the artwork needed to draw them would have left the headline
  // property of this provider true only for the cheap half.
  //
  // Per **surface**, not per page: a home page mounts several `ImagesProvider`s
  // (feed block, collection blocks, profile sections) and each gets its own
  // provider and its own query, with no sharing even where their sticker sets
  // overlap. That is the per-surface design rather than a defect, and it is
  // still far cheaper than the per-card cost it replaced.
  //
  // Deduped here as well as inside the hook: the hook's memo key is the joined
  // id string, and a surface with 500 placements of 20 stickers would otherwise
  // build and join a 500-element array on every render of this provider.
  const cosmeticIds = useMemo(() => {
    const ids = new Set<number>();
    for (const placements of byImage.values())
      for (const placement of placements) ids.add(placement.data.cosmeticId);
    return [...ids];
  }, [byImage]);

  const { sticker } = useStickerCosmetics(cosmeticIds);

  // Resolved once for the surface, like everything else here. Per card it would
  // be N subscriptions to the user's settings, and — because it reads
  // `useRouter` — N context consumers that re-render THROUGH `React.memo` on
  // every routed dialog, defeating the memo the feed has for exactly that.
  const treatment = useStickerTreatment();

  const loading = useMemo(() => {
    const ids = new Set<number>();
    chunks.forEach((chunk, index) => {
      const query = wantPlacements ? combinedQueries[index] : countQueries[index];
      if (query && !query.data && !query.isError) for (const id of chunk) ids.add(id);
    });
    return ids;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chunks, wantPlacements, countStamps, combinedStamps]);

  const value = useMemo(
    () => ({ counts, byImage, sticker, treatment, loading }),
    [counts, byImage, sticker, treatment, loading]
  );

  // The context carries the store, never the value: a context change re-renders every
  // card through `React.memo`, so one page landing would redraw the whole surface.
  const [store] = useState(() => createBatchStore(value));
  useIsomorphicLayoutEffect(() => store.setState(value, true), [store, value]);

  if (!enabled) return <>{children}</>;

  return (
    <StickerPlacementBatchContext.Provider value={store}>
      {children}
    </StickerPlacementBatchContext.Provider>
  );
}

type CardBatch = {
  count: number;
  placements: PlacedSticker[];
  pending: PlacedSticker[];
  sticker: Map<number, ResolvedSticker>;
  treatment: StickerTreatmentKey;
};

const NO_PLACEMENTS: PlacedSticker[] = [];

function createBatchStore(initial: StickerPlacementBatch) {
  const store = createStore<StickerPlacementBatch>(() => initial);
  const cards = new Map<number, CardBatch>();

  /**
   * One card's slice, keeping the previous object while nothing in it changed. A refetched
   * chunk has new placement objects for unchanged rows, so the comparison is by value.
   */
  const select = (batch: StickerPlacementBatch, imageId: number): CardBatch => {
    const previous = cards.get(imageId);
    // A page landing refetches the partial last chunk under a new key: hold what is drawn rather
    // than blank the card and remount its stickers.
    if (previous && batch.loading.has(imageId)) return previous;
    const placements = batch.byImage.get(imageId) ?? NO_PLACEMENTS;
    const sticker = new Map<number, ResolvedSticker>();
    for (const placement of placements) {
      const resolved = batch.sticker.get(placement.data.cosmeticId);
      if (resolved) sticker.set(placement.data.cosmeticId, resolved);
    }
    const next: CardBatch = {
      count: batch.counts[imageId] ?? 0,
      placements,
      pending: placements.filter((placement) => placement.isPending),
      sticker,
      treatment: batch.treatment,
    };
    if (previous && isEqual(previous, next)) return previous;
    cards.set(imageId, next);
    return next;
  };

  return Object.assign(store, { select });
}

type BatchStore = ReturnType<typeof createBatchStore>;

/**
 * What one card gets, or `null` on a surface with no provider.
 *
 * Deliberately no per-card fallback query: a card that quietly fetched for
 * itself would reintroduce exactly the per-card request this exists to avoid,
 * and it would do it invisibly, on whichever surface forgot the provider. A
 * surface without one shows no stickers, which is a thing you can see.
 */
export function useStickerPlacementBatch(imageId: number) {
  const store = useContext(StickerPlacementBatchContext);
  return useStore(
    store ?? NO_STORE,
    useCallback(
      (batch: StickerPlacementBatch | null) =>
        store && batch ? store.select(batch, imageId) : null,
      [store, imageId]
    )
  );
}

const NO_STORE = createStore<StickerPlacementBatch | null>(() => null);
