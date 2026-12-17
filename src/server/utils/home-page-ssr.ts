import { TREE_FARM_ACCESS_INPUT } from '~/components/Events/TreeFarm/tree-farm.types';
import { homeBlockContentId } from '~/components/HomeBlocks/homeBlockContentId';
import { dedupeOrder } from '~/components/HomeBlocks/homeBlockDedupe';
import {
  homeBlockShuffleSeed,
  newHomeBlockShuffleSeed,
  seededShuffle,
} from '~/components/HomeBlocks/homeBlockShuffle';
import { firstCardBlockIndex } from '~/components/HomeBlocks/homeBlockPriority';
import type {
  PrefetchHiddenPreferencesArgs,
  SsrHiddenPreferencesHelpers,
} from '~/server/trpc/feed-go-ssr-prefetch';
import { prefetchHiddenPreferencesForSsr } from '~/server/trpc/feed-go-ssr-prefetch';
import { withTimeoutFallback } from '~/server/utils/timeout-helpers';
import { HOME_BLOCK_ITEMS_PER_ROW } from '~/shared/constants/home-block.constants';
import { capPerUser } from '~/shared/utils/cap-per-user';
import { HomeBlockType } from '~/shared/utils/prisma/enums';

/** A listed home block: what the page reads to place it and to read its content. */
type ListedHomeBlock = Parameters<typeof firstCardBlockIndex>[0][number] &
  Parameters<typeof homeBlockContentId>[0] & {
    metadata?: {
      collection?: { flagRace?: unknown; rows?: number | null; maxPerUser?: number | null } | null;
    } | null;
  };

/** A collection block's content (`homeBlock.getHomeBlock`): what the first-rows trim reads. */
type CollectionBlockContent = {
  collection?: {
    items: { id: number; data?: { user?: { id: number } | null } | null }[];
  } | null;
} | null;

/** The page helpers the home page's prefetch uses. */
export type HomePageSsrHelpers = {
  queryClient: {
    setQueryData(queryKey: readonly unknown[], data: unknown): unknown;
    invalidateQueries(filters: {
      queryKey: readonly unknown[];
      exact: true;
      refetchType: 'none';
    }): Promise<void>;
    removeQueries(filters: { queryKey: readonly unknown[]; exact: true }): void;
  };
  homeBlock: {
    getHomeBlocks: {
      prefetch: (input: Record<string, never>) => Promise<unknown>;
      fetch: (input: Record<string, never>) => Promise<ListedHomeBlock[]>;
    };
    getHomeBlock: {
      fetch: (input: { id: number }) => Promise<CollectionBlockContent>;
      queryOptions: (input: { id: number }) => { queryKey: readonly unknown[] };
    };
  };
  event: { getAccess: { prefetch: (input: { event: string }) => Promise<unknown> } };
};

/**
 * How long the first block's content may hold the server render once the block list is in, and
 * how long the viewer's hidden preferences may hold it. Past it the page renders that block's
 * skeleton, as it does without the prefetch.
 */
export const HOME_FIRST_BLOCK_SSR_TIMEOUT_MS = 300;

/**
 * The rows of a collection block its server render must fill: the block renders `rows` rows of
 * `HOME_BLOCK_ITEMS_PER_ROW` cards and no more (2 rows by default), capped at `maxPerUser` cards
 * per creator. Read from the listed block, the `metadata` its component is given.
 */
type CollectionBlockLayout = { rows?: number | null; maxPerUser?: number | null };

/**
 * How many items, from the front of the block's shuffled order, fill its rows: `rows * 7`, or with
 * `maxPerUser`, the shortest front from which the same per-creator cap (`capPerUser`) yields
 * `rows * 7` cards. Plus one row, for the cards the viewer's hidden preferences take out, which the
 * server does not apply here. Of a fetched pool of up to 100 that the page would otherwise carry
 * whole (~2.7 KB an item), a default 2-row block carries 21.
 */
export function firstRowsLimit(
  shuffledItems: readonly { data?: { user?: { id: number } | null } | null }[],
  { rows, maxPerUser }: CollectionBlockLayout
) {
  const shown = (rows ?? 2) * HOME_BLOCK_ITEMS_PER_ROW;
  let front = Math.min(shown, shuffledItems.length);
  if (maxPerUser) {
    const cards = shuffledItems.map((item) => item.data ?? {});
    while (
      front < shuffledItems.length &&
      capPerUser(cards.slice(0, front), shown, maxPerUser).length < shown
    )
      front++;
  }
  return front + HOME_BLOCK_ITEMS_PER_ROW;
}

/**
 * The first items of a collection block (`firstRowsLimit`) in the order the browser shows them for
 * this page's seed (`useHomeBlockShuffle(items, dedupeOrder(blockIndex))`), kept in the order they
 * were fetched; the same object when that is all of them. `seededShuffle` orders a subset as it
 * orders the whole list, and the block's hidden-preference filter and per-creator cap keep the order
 * they are given, so the cards it renders from these items are the front of the cards it renders
 * from the whole block: once the browser has the whole block, more cards fill in after them and no
 * shown card moves. Its dedupe against the blocks above it can move an item back; it moves nothing
 * here only because the first block of cards has no block of cards above it.
 *
 * Accepted: the server reads the block's shared cache entry and the browser's refetch goes through a
 * 60-second edge cache, so right after the collection changes the two can be different answers and
 * the shown cards can change once when the whole block lands.
 */
export function firstRowsOfCollectionBlock<T extends CollectionBlockContent>(
  content: T,
  {
    pageSeed,
    blockIndex,
    layout = {},
  }: { pageSeed: number; blockIndex: number; layout?: CollectionBlockLayout }
): T {
  const items = content?.collection?.items;
  if (!content?.collection || !items) return content;
  const seed = homeBlockShuffleSeed(pageSeed, dedupeOrder(blockIndex));
  const shuffled = seededShuffle(items, seed);
  const limit = firstRowsLimit(shuffled, layout);
  if (items.length <= limit) return content;
  const first = new Set(shuffled.slice(0, limit));
  return {
    ...content,
    collection: { ...content.collection, items: items.filter((item) => first.has(item)) },
  };
}

/**
 * The input the home page's block component sends for a block's content
 * (`homeBlock.getHomeBlock.useQuery({ id: homeBlockContentId(block) })`), so a prefetch under it
 * is the entry the component reads.
 */
function homeBlockContentInput(block: ListedHomeBlock) {
  return { id: homeBlockContentId(block) };
}

/** The request a first-block prefetch is for (`homeFirstBlockSsr` on). */
export type HomeFirstBlockSsrRequest = Omit<PrefetchHiddenPreferencesArgs, 'ssg'>;

/** A first-block prefetch: the request, and the page's shuffle seed its first rows are picked by. */
export type HomeFirstBlockSsrPrefetch = HomeFirstBlockSsrRequest & { pageSeed: number };

/**
 * The home page's server props. With `homeFirstBlockSsr`, the first block of cards is prefetched
 * and the page gets a shuffle seed, so that block's server render and the browser's first render
 * show its cards in the same order. No helpers (a client navigation): nothing, and no seed.
 */
export async function resolveHomePageProps(
  ssg: (HomePageSsrHelpers & SsrHiddenPreferencesHelpers) | null | undefined,
  request: Omit<HomeFirstBlockSsrRequest, 'features'> & {
    features:
      | (HomeFirstBlockSsrRequest['features'] & { homeFirstBlockSsr?: boolean })
      | null
      | undefined;
  },
  {
    prefetchHiddenPreferences = prefetchHiddenPreferencesForSsr,
    newSeed = newHomeBlockShuffleSeed,
  }: {
    prefetchHiddenPreferences?: (args: PrefetchHiddenPreferencesArgs) => Promise<void>;
    newSeed?: () => number;
  } = {}
): Promise<{ props: { homeShuffleSeed?: number } }> {
  if (!ssg) return { props: {} };
  if (!request.features?.homeFirstBlockSsr) {
    await prefetchHomePageForSsr(ssg);
    return { props: {} };
  }
  const homeShuffleSeed = newSeed();
  await prefetchHomePageForSsr(
    ssg,
    { ...request, pageSeed: homeShuffleSeed },
    prefetchHiddenPreferences
  );
  return { props: { homeShuffleSeed } };
}

/**
 * Puts the first rows of a collection block (`firstRowsOfCollectionBlock`) in the page's state, under
 * the key the block's component reads, marked invalidated unless they are the whole block: the
 * browser hydrates them, renders them, and fetches the whole block on mount (every query is
 * `staleTime: Infinity`, so without the mark it would take the trimmed answer for the whole one and
 * never ask). The whole answer never enters the page's state unless it is no bigger than its first
 * rows. A late answer leaves nothing behind: the block is then the client's, as before.
 */
async function prefetchFirstRowsOfCollectionBlock(
  ssg: HomePageSsrHelpers,
  block: ListedHomeBlock,
  { pageSeed, blockIndex }: { pageSeed: number; blockIndex: number }
) {
  const input = homeBlockContentInput(block);
  const { queryKey } = ssg.homeBlock.getHomeBlock.queryOptions(input);
  const layout = block.metadata?.collection ?? {};
  const trimmed = ssg.homeBlock.getHomeBlock.fetch(input).then((content) => {
    const firstRows = firstRowsOfCollectionBlock(content, { pageSeed, blockIndex, layout });
    // Nothing trimmed: the whole answer is already cached, and is the whole block.
    if (firstRows === content) return true;
    // In one synchronous step, so the page's state never holds the trimmed answer unmarked.
    ssg.queryClient.setQueryData(queryKey, firstRows);
    void ssg.queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
    return true;
  });
  const done = await withTimeoutFallback(
    trimmed.catch(() => false),
    HOME_FIRST_BLOCK_SSR_TIMEOUT_MS,
    false
  );
  if (!done) {
    // `fetch` caches the whole answer under the block's key as it lands. Removing the entry
    // cancels the fetch still in flight (its promise rejects, so the trim above never runs), and a
    // whole answer that did land is gone: a late or failed block is never put in the page.
    ssg.queryClient.removeQueries({ queryKey, exact: true });
  }
}

/**
 * What the home page's server render prefetches: the home blocks, and the viewer's Tree Farm
 * access. With `firstBlock` (the request, when `homeFirstBlockSsr` is on), also the content of the
 * first block of cards and the viewer's hidden preferences.
 *
 * - The Tree Farm's home block renders only once the viewer's access is known, so without it its
 *   banner (often the page's largest paint) is missing from the server render. The input is the
 *   object `useTreeFarmAccess` sends.
 * - The first block of cards (`firstCardBlockIndex`, the block whose first cards get `priority`)
 *   renders its cards only once its content and the hidden preferences it filters by are loaded.
 *   Without both, the server renders a skeleton, and the first card's image (the page's largest
 *   paint when no banner is above it) is found only after hydration. Only that block is fetched:
 *   the rest are below it. Its content is the shared cached answer every viewer of the block reads.
 *   Only its first rows go in the page (`prefetchFirstRowsOfCollectionBlock`), and only for a
 *   collection block, the one kind trimmed: any other kind, or a Flag Race row (which shows every
 *   item), is left to the client as without the flag rather than put in the page whole.
 *
 * Every answer is per viewer where the procedure makes it so, and the page's helpers ask as its own
 * viewer. A failed or late first-block prefetch leaves that block to the client, as before.
 */
export function prefetchHomePageForSsr(
  ssg: HomePageSsrHelpers & SsrHiddenPreferencesHelpers,
  firstBlock?: HomeFirstBlockSsrPrefetch | null,
  // Injectable so tests can assert the viewer args.
  prefetchHiddenPreferences: (
    args: PrefetchHiddenPreferencesArgs
  ) => Promise<void> = prefetchHiddenPreferencesForSsr
) {
  if (!firstBlock) {
    return Promise.all([
      ssg.homeBlock.getHomeBlocks.prefetch({}),
      ssg.event.getAccess.prefetch(TREE_FARM_ACCESS_INPUT),
    ]);
  }

  const { pageSeed, ...request } = firstBlock;
  const blocksAndFirstBlock = ssg.homeBlock.getHomeBlocks.fetch({}).then(
    (blocks) => {
      const blockIndex = firstCardBlockIndex(blocks);
      if (blockIndex < 0) return;
      const block = blocks[blockIndex];
      if (block.type !== HomeBlockType.Collection || block.metadata?.collection?.flagRace) return;
      return prefetchFirstRowsOfCollectionBlock(ssg, block, { pageSeed, blockIndex });
    },
    // `prefetch` swallows a failure, and the client asks again; so does this.
    () => undefined
  );

  // Capped like the block. A late or failed answer is not in the page's state (only a finished
  // query is dehydrated), so the block renders a skeleton until the browser has the preferences,
  // as it does without this prefetch: never its cards unfiltered.
  const hiddenPreferences = withTimeoutFallback(
    prefetchHiddenPreferences({ ssg, ...request }).catch(() => undefined),
    HOME_FIRST_BLOCK_SSR_TIMEOUT_MS,
    undefined
  );

  return Promise.all([
    blocksAndFirstBlock,
    ssg.event.getAccess.prefetch(TREE_FARM_ACCESS_INPUT),
    hiddenPreferences,
  ]);
}
