import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrefetchHiddenPreferencesArgs } from '~/server/trpc/feed-go-ssr-prefetch';
import {
  HOME_FIRST_BLOCK_SSR_TIMEOUT_MS,
  prefetchHomePageForSsr,
} from '~/server/utils/home-page-ssr';
import { HomeBlockType } from '~/shared/utils/prisma/enums';

/**
 * The home page's server render prefetches under the keys its components read:
 * - the viewer's Tree Farm access under `useTreeFarmAccess`'s `{ event: 'treefarm2026' }`;
 * - with `homeFirstBlockSsr` on, the first block of cards' content under the `{ id }` that block's
 *   component sends (`homeBlockContentId`: a system block's clone reads its source's id).
 *
 * A prefetch under any other input is a cache miss, the same as none: the block renders a skeleton
 * on the server, and its first card's image is requested only after hydration.
 */

/**
 * Page helpers that record each prefetch's procedure and input; `blocks` is the listed blocks, or
 * how the list is answered.
 */
function recordingHelpers(
  blocks: unknown[] | (() => Promise<unknown[]>) = [],
  getHomeBlock: (input: unknown) => Promise<unknown> = async () => undefined
) {
  const prefetched: [string, unknown][] = [];
  const query = (name: string) => ({
    prefetch: async (input: unknown) => {
      prefetched.push([name, input]);
    },
  });
  return {
    prefetched,
    ssg: {
      queryClient: {} as never,
      homeBlock: {
        getHomeBlocks: {
          ...query('homeBlock.getHomeBlocks'),
          fetch: async (input: unknown) => {
            prefetched.push(['homeBlock.getHomeBlocks', input]);
            return (typeof blocks === 'function' ? await blocks() : blocks) as never;
          },
        },
        getHomeBlock: {
          prefetch: (input: unknown) => {
            prefetched.push(['homeBlock.getHomeBlock', input]);
            return getHomeBlock(input);
          },
        },
      },
      event: { getAccess: query('event.getAccess') },
      hiddenPreferences: { getHidden: query('hiddenPreferences.getHidden') as never },
    },
  };
}

// A listed block of each kind the first-card rule looks at. Ids are distinct from each other and
// from every source id, so a prefetch under the wrong block's id, or under the block's own id
// where the page reads its source's, cannot pass.
const SOCIAL = { id: 11, type: HomeBlockType.Social, metadata: {} };
const TREE_FARM = {
  id: 12,
  type: HomeBlockType.Collection,
  metadata: { collection: { treeFarm: true } },
};
// A viewer's clone of a system block: the page reads the source's content (id 501).
const FEED_CLONE = {
  id: 13,
  type: HomeBlockType.Feed,
  metadata: {},
  sourceId: 501,
  source: { userId: -1 },
};
const COLLECTION = { id: 14, type: HomeBlockType.Collection, metadata: { collection: { id: 9 } } };

const SESSION = {
  user: { id: 5, username: 'lantern-viewer', isModerator: false },
} as PrefetchHiddenPreferencesArgs['session'];
const FEATURES = { hiddenPrefsCompact: true };
const REQ = { url: '/', headers: {} } as never;
/** Stands in for the hidden-preferences prefetch where a case does not read it. */
const skipHiddenPreferences = async () => undefined;

afterEach(() => {
  vi.useRealTimers();
});

describe('prefetchHomePageForSsr', () => {
  it("with the flag off: the home blocks and the viewer's Tree Farm access only", async () => {
    const { ssg, prefetched } = recordingHelpers([FEED_CLONE]);

    await prefetchHomePageForSsr(ssg);

    // The literal, not the shared constant: this pins what the hook sends.
    expect(prefetched).toEqual([
      ['homeBlock.getHomeBlocks', {}],
      ['event.getAccess', { event: 'treefarm2026' }],
    ]);
  });

  it('with the flag on: the first block of cards, under the id its component reads', async () => {
    const { ssg, prefetched } = recordingHelpers([SOCIAL, TREE_FARM, FEED_CLONE, COLLECTION]);
    const hidden: PrefetchHiddenPreferencesArgs[] = [];

    await prefetchHomePageForSsr(
      ssg,
      { req: REQ, session: SESSION, features: FEATURES },
      async (args) => {
        hidden.push(args);
      }
    );

    // The Social block shows no cards and the Tree Farm block only its banner, so the first block
    // of cards is the feed clone, read by its source's id. The collection block below is not read.
    expect(prefetched).toEqual(
      expect.arrayContaining([
        ['homeBlock.getHomeBlocks', {}],
        ['event.getAccess', { event: 'treefarm2026' }],
        ['homeBlock.getHomeBlock', { id: 501 }],
      ])
    );
    expect(prefetched).toHaveLength(3);

    // The hidden preferences the block filters by, asked as the page's own viewer.
    expect(hidden).toHaveLength(1);
    expect(hidden[0].ssg).toBe(ssg);
    expect(hidden[0].req).toBe(REQ);
    expect(hidden[0].session).toBe(SESSION);
    expect(hidden[0].features).toBe(FEATURES);
  });

  it("reads a viewer's own block by its own id", async () => {
    const { ssg, prefetched } = recordingHelpers([SOCIAL, COLLECTION, FEED_CLONE]);

    await prefetchHomePageForSsr(
      ssg,
      { req: REQ, session: SESSION, features: FEATURES },
      skipHiddenPreferences
    );

    expect(prefetched.filter(([name]) => name === 'homeBlock.getHomeBlock')).toEqual([
      ['homeBlock.getHomeBlock', { id: 14 }],
    ]);
  });

  it('reads no block content when no block shows cards', async () => {
    const { ssg, prefetched } = recordingHelpers([SOCIAL, TREE_FARM]);

    await prefetchHomePageForSsr(
      ssg,
      { req: REQ, session: SESSION, features: FEATURES },
      skipHiddenPreferences
    );

    expect(prefetched.map(([name]) => name)).not.toContain('homeBlock.getHomeBlock');
  });

  it('does not hold the render past the timeout for a slow block', async () => {
    vi.useFakeTimers();
    const { ssg } = recordingHelpers([COLLECTION], () => new Promise(() => undefined));
    let settled = false;

    const done = prefetchHomePageForSsr(
      ssg,
      { req: REQ, session: SESSION, features: FEATURES },
      skipHiddenPreferences
    ).then(() => {
      settled = true;
    });

    // Literal: the bound is 300 ms, not whatever the constant says.
    expect(HOME_FIRST_BLOCK_SSR_TIMEOUT_MS).toBe(300);
    await vi.advanceTimersByTimeAsync(299);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(settled).toBe(true);
  });

  it('renders without the first block when the block list fails, and does not throw', async () => {
    const { ssg, prefetched } = recordingHelpers(() => Promise.reject(new Error('list failed')));

    await expect(
      prefetchHomePageForSsr(
        ssg,
        { req: REQ, session: SESSION, features: FEATURES },
        skipHiddenPreferences
      )
    ).resolves.toBeDefined();

    expect(prefetched).toEqual([
      ['homeBlock.getHomeBlocks', {}],
      ['event.getAccess', { event: 'treefarm2026' }],
    ]);
  });

  describe('the hidden preferences, held to 300 ms like the block', () => {
    const BLOCK_KEY = ['homeBlock.getHomeBlock', { id: 14 }];
    const HIDDEN_KEY = ['hiddenPreferences.getHidden'];

    /** Helpers over a real query client: the block answers at once, the preferences as given. */
    function queryClientHelpers(hiddenAnswer: () => Promise<unknown>) {
      const queryClient = new QueryClient();
      const { ssg } = recordingHelpers([COLLECTION], (input) =>
        queryClient.prefetchQuery({
          queryKey: ['homeBlock.getHomeBlock', input],
          queryFn: async () => ({ id: 14, items: [] }),
        })
      );
      const prefetchHidden = () =>
        queryClient.prefetchQuery({ queryKey: HIDDEN_KEY, queryFn: hiddenAnswer });
      return { ssg: { ...ssg, queryClient: queryClient as never }, queryClient, prefetchHidden };
    }

    const states = (queryClient: QueryClient) =>
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => [query.queryKey, query.state.status]);

    it('does not hold the render past 300 ms, and a late answer is left unfinished', async () => {
      vi.useFakeTimers();
      const { ssg, queryClient, prefetchHidden } = queryClientHelpers(
        () => new Promise(() => undefined)
      );
      let settled = false;

      const done = prefetchHomePageForSsr(
        ssg,
        { req: REQ, session: SESSION, features: FEATURES },
        prefetchHidden
      ).then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(299);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(settled).toBe(true);

      // Only a finished query is dehydrated (`dehydrateSsgState`), so the page's state holds the
      // block but not the preferences: the block renders a skeleton until the browser has them.
      expect(states(queryClient)).toEqual([
        [HIDDEN_KEY, 'pending'],
        [BLOCK_KEY, 'success'],
      ]);
    });

    it('renders without the preferences when their prefetch throws', async () => {
      const { ssg, queryClient } = queryClientHelpers(async () => ({}));

      await expect(
        prefetchHomePageForSsr(ssg, { req: REQ, session: SESSION, features: FEATURES }, () =>
          Promise.reject(new Error('preferences failed'))
        )
      ).resolves.toBeDefined();

      expect(states(queryClient)).toEqual([[BLOCK_KEY, 'success']]);
    });
  });
});
