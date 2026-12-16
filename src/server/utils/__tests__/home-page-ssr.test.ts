import { describe, expect, it } from 'vitest';
import { prefetchHomePageForSsr } from '~/server/utils/home-page-ssr';

/**
 * The home page's server render prefetches the viewer's Tree Farm access under the key
 * `useTreeFarmAccess` reads (its input is `{ event: 'treefarm2026' }`). Unprefetched, the Tree
 * Farm home block renders no banner on the server, and the banner's `priority` image is requested
 * only after hydration. A prefetch under any other input is a cache miss, the same as none.
 */

/** Page helpers that record each prefetch's procedure and input. */
function recordingHelpers() {
  const prefetched: [string, unknown][] = [];
  const query = (name: string) => ({
    prefetch: async (input: unknown) => {
      prefetched.push([name, input]);
    },
  });
  return {
    prefetched,
    ssg: {
      homeBlock: { getHomeBlocks: query('homeBlock.getHomeBlocks') },
      event: { getAccess: query('event.getAccess') },
    },
  };
}

describe('prefetchHomePageForSsr', () => {
  it("prefetches the home blocks and the viewer's Tree Farm access, keyed as the hook asks", async () => {
    const { ssg, prefetched } = recordingHelpers();

    await prefetchHomePageForSsr(ssg);

    // The literal, not the shared constant: this pins what the hook sends.
    expect(prefetched).toEqual([
      ['homeBlock.getHomeBlocks', {}],
      ['event.getAccess', { event: 'treefarm2026' }],
    ]);
  });
});
