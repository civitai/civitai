import type { DehydratedState } from '@tanstack/react-query';
import { dehydrate, hydrate, QueryClient, QueryObserver } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dedupeOrder } from '~/components/HomeBlocks/homeBlockDedupe';
import {
  HomeBlockShuffleSeedProvider,
  useHomeBlockShuffle,
} from '~/components/HomeBlocks/homeBlockShuffle';
import type { PrefetchHiddenPreferencesArgs } from '~/server/trpc/feed-go-ssr-prefetch';
import {
  HOME_FIRST_BLOCK_SSR_TIMEOUT_MS,
  prefetchHomePageForSsr,
} from '~/server/utils/home-page-ssr';
import { capPerUser } from '~/shared/utils/cap-per-user';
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
  getHomeBlock: (input: unknown) => Promise<unknown> = async () => null
) {
  const prefetched: [string, unknown][] = [];
  const query = (name: string) => ({
    prefetch: async (input: unknown) => {
      prefetched.push([name, input]);
    },
  });
  // A real query client: `getHomeBlock.fetch` caches its answer under the key `queryOptions` names,
  // as the page's helpers do.
  const queryClient = new QueryClient();
  const blockKey = (input: unknown) => ['homeBlock.getHomeBlock', input];
  return {
    prefetched,
    queryClient,
    ssg: {
      queryClient,
      homeBlock: {
        getHomeBlocks: {
          ...query('homeBlock.getHomeBlocks'),
          fetch: async (input: unknown) => {
            prefetched.push(['homeBlock.getHomeBlocks', input]);
            return (typeof blocks === 'function' ? await blocks() : blocks) as never;
          },
        },
        getHomeBlock: {
          fetch: (input: { id: number }) => {
            prefetched.push(['homeBlock.getHomeBlock', input]);
            return queryClient.fetchQuery({
              queryKey: blockKey(input),
              queryFn: () => getHomeBlock(input),
            }) as never;
          },
          queryOptions: (input: { id: number }) => ({ queryKey: blockKey(input) }),
          // The page's helpers have it too: a prefetch caches the whole answer under the same key.
          prefetch: (input: { id: number }) => {
            prefetched.push(['homeBlock.getHomeBlock', input]);
            return queryClient.prefetchQuery({
              queryKey: blockKey(input),
              queryFn: () => getHomeBlock(input),
            });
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
const COLLECTION_CLONE = {
  id: 13,
  type: HomeBlockType.Collection,
  metadata: { collection: { id: 8 } },
  sourceId: 501,
  source: { userId: -1 },
};
const COLLECTION = { id: 14, type: HomeBlockType.Collection, metadata: { collection: { id: 9 } } };
const FEED = { id: 15, type: HomeBlockType.Feed, metadata: {} };
const FLAG_RACE = {
  id: 16,
  type: HomeBlockType.Collection,
  metadata: { collection: { id: 10, flagRace: 'flag-race-1' } },
};

const SESSION = {
  user: { id: 5, username: 'lantern-viewer', isModerator: false },
} as PrefetchHiddenPreferencesArgs['session'];
const FEATURES = { hiddenPrefsCompact: true };
const REQ = { url: '/', headers: {} } as never;
const PAGE_SEED = 424242;
/** The flag-on request: the page's viewer, and the seed its first rows are picked by. */
const FIRST_BLOCK = { req: REQ, session: SESSION, features: FEATURES, pageSeed: PAGE_SEED };
/** Stands in for the hidden-preferences prefetch where a case does not read it. */
const skipHiddenPreferences = async () => undefined;

afterEach(() => {
  vi.useRealTimers();
});

describe('prefetchHomePageForSsr', () => {
  it("with the flag off: the home blocks and the viewer's Tree Farm access only", async () => {
    const { ssg, prefetched } = recordingHelpers([COLLECTION_CLONE]);

    await prefetchHomePageForSsr(ssg);

    // The literal, not the shared constant: this pins what the hook sends.
    expect(prefetched).toEqual([
      ['homeBlock.getHomeBlocks', {}],
      ['event.getAccess', { event: 'treefarm2026' }],
    ]);
  });

  it('with the flag on: the first block of cards, under the id its component reads', async () => {
    const { ssg, prefetched } = recordingHelpers([SOCIAL, TREE_FARM, COLLECTION_CLONE, COLLECTION]);
    const hidden: PrefetchHiddenPreferencesArgs[] = [];

    await prefetchHomePageForSsr(ssg, FIRST_BLOCK, async (args) => {
      hidden.push(args);
    });

    // The Social block shows no cards and the Tree Farm block only its banner, so the first block
    // of cards is the collection clone, read by its source's id. The collection block below is not
    // read.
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
    const { ssg, prefetched } = recordingHelpers([SOCIAL, COLLECTION, COLLECTION_CLONE]);

    await prefetchHomePageForSsr(ssg, FIRST_BLOCK, skipHiddenPreferences);

    expect(prefetched.filter(([name]) => name === 'homeBlock.getHomeBlock')).toEqual([
      ['homeBlock.getHomeBlock', { id: 14 }],
    ]);
  });

  it('reads no block content when no block shows cards', async () => {
    const { ssg, prefetched } = recordingHelpers([SOCIAL, TREE_FARM]);

    await prefetchHomePageForSsr(ssg, FIRST_BLOCK, skipHiddenPreferences);

    expect(prefetched.map(([name]) => name)).not.toContain('homeBlock.getHomeBlock');
  });

  it('does not hold the render past the timeout for a slow block', async () => {
    vi.useFakeTimers();
    const { ssg } = recordingHelpers([COLLECTION], () => new Promise(() => undefined));
    let settled = false;

    const done = prefetchHomePageForSsr(ssg, FIRST_BLOCK, skipHiddenPreferences).then(() => {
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
      prefetchHomePageForSsr(ssg, FIRST_BLOCK, skipHiddenPreferences)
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
      const { ssg, queryClient } = recordingHelpers([COLLECTION], async () => ({
        id: 14,
        collection: { items: [] },
      }));
      const prefetchHidden = () =>
        queryClient.prefetchQuery({ queryKey: HIDDEN_KEY, queryFn: hiddenAnswer });
      return { ssg, queryClient, prefetchHidden };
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

      const done = prefetchHomePageForSsr(ssg, FIRST_BLOCK, prefetchHidden).then(() => {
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
        prefetchHomePageForSsr(ssg, FIRST_BLOCK, () =>
          Promise.reject(new Error('preferences failed'))
        )
      ).resolves.toBeDefined();

      expect(states(queryClient)).toEqual([[BLOCK_KEY, 'success']]);
    });
  });
});

describe("the first block's first rows (homeFirstBlockSsr)", () => {
  // A 100-item collection block below the Tree Farm's banner, so it is the page's block 1 and the
  // browser shuffles it salted by dedupeOrder(1) = 1000: a server that picked by block 0's salt
  // would pick other items. Item ids are distinct from each other and from their entities' ids.
  const BLOCK_INDEX = 1;
  const ITEMS = Array.from({ length: 100 }, (_, i) => ({
    id: 7001 + i * 13,
    type: 'image' as const,
    data: { id: 90001 + i },
  }));
  const CONTENT = { id: 14, collection: { id: 9, name: 'Featured Images', items: ITEMS } };
  const BLOCK_KEY = ['homeBlock.getHomeBlock', { id: 14 }];
  // Literal: two rows of seven cards, and a row of margin for the viewer's hidden preferences.
  const FIRST_ROWS = 21;

  async function serverRender(
    content: () => Promise<unknown> = async () => CONTENT,
    block: unknown = COLLECTION
  ) {
    const { ssg, queryClient } = recordingHelpers([TREE_FARM, block], content);
    await prefetchHomePageForSsr(ssg, FIRST_BLOCK, skipHiddenPreferences);
    // What the page hands the browser (`dehydrateSsgState` keeps the finished queries).
    return dehydrate(queryClient, {
      shouldDehydrateQuery: (query) => query.state.status === 'success',
    });
  }

  const blockIn = (state: DehydratedState) =>
    state.queries.find((query) => JSON.stringify(query.queryKey) === JSON.stringify(BLOCK_KEY));

  const itemsIn = (state: DehydratedState) =>
    (blockIn(state)?.state.data as typeof CONTENT | undefined)?.collection.items ?? [];

  /** The item ids in the order the collection block renders `items` for the page's seed. */
  function browserOrder(items: readonly { id: number }[]) {
    let order: number[] = [];
    const Probe = () => {
      order = useHomeBlockShuffle(items, dedupeOrder(BLOCK_INDEX)).map((item) => item.id);
      return null;
    };
    renderToString(
      createElement(HomeBlockShuffleSeedProvider, { seed: PAGE_SEED }, createElement(Probe))
    );
    return order;
  }

  it('puts only the first two rows (and a row of margin) of a 100-item block in the page', async () => {
    const state = await serverRender();

    const items = itemsIn(state);
    expect(items).toHaveLength(FIRST_ROWS);
    const ids = new Set(ITEMS.map((item) => item.id));
    expect(items.every((item) => ids.has(item.id))).toBe(true);
    // The rest of the answer is kept.
    expect((blockIn(state)?.state.data as typeof CONTENT).collection.name).toBe('Featured Images');
  });

  it('shows those items first, in the places the whole block puts them', async () => {
    const state = await serverRender();

    const first = browserOrder(itemsIn(state));
    expect(first).toHaveLength(FIRST_ROWS);
    expect(first).toEqual(browserOrder(ITEMS).slice(0, FIRST_ROWS));
  });

  it("carries a taller block's every row, and the row of margin", async () => {
    const state = await serverRender(async () => CONTENT, {
      ...COLLECTION,
      metadata: { collection: { id: 9, rows: 3 } },
    });

    // Literal: three rows of seven, and one more.
    expect(itemsIn(state)).toHaveLength(28);
  });

  it("carries enough of a maxPerUser block for the per-creator cap to fill the block's rows", async () => {
    // 60 items from three creators first, then 40 creators with one each: under a cap of one
    // card per creator, the front of the shuffled order runs out of creators long before 14.
    const items = ITEMS.map((item, i) => ({
      ...item,
      data: { ...item.data, user: { id: i < 60 ? 501 + (i % 3) : 601 + i } },
    }));
    const content = { ...CONTENT, collection: { ...CONTENT.collection, items } };
    const state = await serverRender(async () => content, {
      ...COLLECTION,
      metadata: { collection: { id: 9, rows: 2, maxPerUser: 1 } },
    });

    // What the block renders: its browser order, capped at one card per creator, two rows.
    const rendered = (list: typeof items) => {
      const byId = new Map(list.map((item) => [item.id, item]));
      const ordered = browserOrder(list).map((id) => byId.get(id)!.data);
      return capPerUser(ordered, 14, 1).map((data) => data.id);
    };
    const carried = itemsIn(state) as typeof items;
    expect(carried.length).toBeLessThan(items.length);
    expect(rendered(carried)).toHaveLength(14);
    expect(rendered(carried)).toEqual(rendered(items));
  });

  it('puts a block that fits whole in the page as fetched, not marked for a refetch', async () => {
    const small = { ...CONTENT, collection: { ...CONTENT.collection, items: ITEMS.slice(0, 10) } };
    const state = await serverRender(async () => small);

    expect(itemsIn(state)).toHaveLength(10);
    expect(blockIn(state)?.state.isInvalidated).toBe(false);
  });

  it('has the browser fetch the whole block on mount, though every query is fresh forever', async () => {
    const state = await serverRender();
    const browser = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    hydrate(browser, state);
    const queryFn = vi.fn(async () => CONTENT);

    // The browser starts from the first rows (what the server rendered)...
    expect((browser.getQueryData(BLOCK_KEY) as typeof CONTENT).collection.items).toHaveLength(
      FIRST_ROWS
    );
    // ...and mounting the block's query fetches the whole block.
    const observer = new QueryObserver(browser, { queryKey: BLOCK_KEY, queryFn });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false));
    unsubscribe();

    expect(queryFn).toHaveBeenCalledTimes(1);
    expect((observer.getCurrentResult().data as typeof CONTENT).collection.items).toHaveLength(100);
  });

  it('leaves a late block out of the page entirely, even once it lands', async () => {
    vi.useFakeTimers();
    let land: (content: unknown) => void = () => undefined;
    const { ssg, queryClient } = recordingHelpers(
      [TREE_FARM, COLLECTION],
      () => new Promise((resolve) => (land = resolve))
    );
    const done = prefetchHomePageForSsr(ssg, FIRST_BLOCK, skipHiddenPreferences);
    await vi.advanceTimersByTimeAsync(HOME_FIRST_BLOCK_SSR_TIMEOUT_MS);
    await done;
    land(CONTENT);
    await vi.advanceTimersByTimeAsync(0);

    expect(queryClient.getQueryData(BLOCK_KEY)).toBeUndefined();
  });

  it('leaves a first block of another kind, or a Flag Race row, to the browser', async () => {
    for (const block of [FEED, FLAG_RACE]) {
      const { ssg, prefetched, queryClient } = recordingHelpers([block], async () => CONTENT);
      await prefetchHomePageForSsr(ssg, FIRST_BLOCK, skipHiddenPreferences);

      expect(prefetched.map(([name]) => name)).not.toContain('homeBlock.getHomeBlock');
      expect(queryClient.getQueryCache().getAll()).toEqual([]);
    }
  });
});
