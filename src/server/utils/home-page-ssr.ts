import { TREE_FARM_ACCESS_INPUT } from '~/components/Events/TreeFarm/tree-farm.types';
import { homeBlockContentId } from '~/components/HomeBlocks/homeBlockContentId';
import { newHomeBlockShuffleSeed } from '~/components/HomeBlocks/homeBlockShuffle';
import { firstCardBlockIndex } from '~/components/HomeBlocks/homeBlockPriority';
import type {
  PrefetchHiddenPreferencesArgs,
  SsrHiddenPreferencesHelpers,
} from '~/server/trpc/feed-go-ssr-prefetch';
import { prefetchHiddenPreferencesForSsr } from '~/server/trpc/feed-go-ssr-prefetch';
import { withTimeoutFallback } from '~/server/utils/timeout-helpers';

/** A listed home block: what the page reads to place it and to read its content. */
type ListedHomeBlock = Parameters<typeof firstCardBlockIndex>[0][number] &
  Parameters<typeof homeBlockContentId>[0];

/** The page helpers the home page's prefetch uses. */
export type HomePageSsrHelpers = {
  homeBlock: {
    getHomeBlocks: {
      prefetch: (input: Record<string, never>) => Promise<unknown>;
      fetch: (input: Record<string, never>) => Promise<ListedHomeBlock[]>;
    };
    getHomeBlock: { prefetch: (input: { id: number }) => Promise<unknown> };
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
 * The input the home page's block component sends for a block's content
 * (`homeBlock.getHomeBlock.useQuery({ id: homeBlockContentId(block) })`), so a prefetch under it
 * is the entry the component reads.
 */
function homeBlockContentInput(block: ListedHomeBlock) {
  return { id: homeBlockContentId(block) };
}

/** The request a first-block prefetch is for (`homeFirstBlockSsr` on). */
export type HomeFirstBlockSsrRequest = Omit<PrefetchHiddenPreferencesArgs, 'ssg'>;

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
  await prefetchHomePageForSsr(ssg, request, prefetchHiddenPreferences);
  return { props: { homeShuffleSeed: newSeed() } };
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
 *
 * Every answer is per viewer where the procedure makes it so, and the page's helpers ask as its own
 * viewer. A failed or late first-block prefetch leaves that block to the client, as before.
 */
export function prefetchHomePageForSsr(
  ssg: HomePageSsrHelpers & SsrHiddenPreferencesHelpers,
  firstBlock?: HomeFirstBlockSsrRequest | null,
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

  const blocksAndFirstBlock = ssg.homeBlock.getHomeBlocks.fetch({}).then(
    (blocks) => {
      const index = firstCardBlockIndex(blocks);
      if (index < 0) return;
      return withTimeoutFallback(
        ssg.homeBlock.getHomeBlock.prefetch(homeBlockContentInput(blocks[index])),
        HOME_FIRST_BLOCK_SSR_TIMEOUT_MS,
        undefined
      );
    },
    // `prefetch` swallows a failure, and the client asks again; so does this.
    () => undefined
  );

  // Capped like the block. A late or failed answer is not in the page's state (only a finished
  // query is dehydrated), so the block renders a skeleton until the browser has the preferences,
  // as it does without this prefetch: never its cards unfiltered.
  const hiddenPreferences = withTimeoutFallback(
    prefetchHiddenPreferences({ ssg, ...firstBlock }).catch(() => undefined),
    HOME_FIRST_BLOCK_SSR_TIMEOUT_MS,
    undefined
  );

  return Promise.all([
    blocksAndFirstBlock,
    ssg.event.getAccess.prefetch(TREE_FARM_ACCESS_INPUT),
    hiddenPreferences,
  ]);
}
