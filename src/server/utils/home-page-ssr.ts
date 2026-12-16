import { TREE_FARM_ACCESS_INPUT } from '~/components/Events/TreeFarm/tree-farm.types';

/** The page helpers the home page's prefetch uses. */
export type HomePageSsrHelpers = {
  homeBlock: { getHomeBlocks: { prefetch: (input: Record<string, never>) => Promise<unknown> } };
  event: { getAccess: { prefetch: (input: { event: string }) => Promise<unknown> } };
};

/**
 * What the home page's server render prefetches: the home blocks, and the viewer's Tree Farm
 * access.
 *
 * The Tree Farm's home block renders only once the viewer's access is known, so without the
 * second its banner (often the page's largest paint) is missing from the server render. The answer
 * is per viewer, and the page's helpers ask as its own viewer. The input is the object
 * `useTreeFarmAccess` sends, so the prefetched answer lands under the key the hook reads.
 */
export function prefetchHomePageForSsr(ssg: HomePageSsrHelpers) {
  return Promise.all([
    ssg.homeBlock.getHomeBlocks.prefetch({}),
    ssg.event.getAccess.prefetch(TREE_FARM_ACCESS_INPUT),
  ]);
}
