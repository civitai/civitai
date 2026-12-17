import { describe, expect, it, vi } from 'vitest';

// The wrapper only plumbs the helpers, session and flags into `resolver`; what the home page
// prefetches, and whether it hands the page a shuffle seed, is the resolver's, so it is called
// directly with what it would receive for a full page load.
vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: (config: unknown) => config,
}));

const hiddenPreferencesPrefetches: unknown[] = [];
vi.mock('~/server/trpc/feed-go-ssr-prefetch', () => ({
  prefetchHiddenPreferencesForSsr: async (args: unknown) => {
    hiddenPreferencesPrefetches.push(args);
  },
}));

type Resolver = (args: {
  ssg: unknown;
  ctx: { req: unknown };
  session: unknown;
  features: Record<string, boolean>;
}) => Promise<{ props: Record<string, unknown> }>;

const page = (await import('~/pages/index')) as unknown as {
  getServerSideProps: { resolver: Resolver };
};

// A viewer's own collection block: the first block of cards, read by its own id.
const COLLECTION = { id: 14, type: 'Collection', metadata: { collection: { id: 9 } } };

/** Page helpers that record each call: `prefetch` and `fetch` by procedure, and the input. */
function recordingHelpers() {
  const calls: [string, unknown][] = [];
  const record =
    (name: string, answer: unknown = undefined) =>
    async (input: unknown) => {
      calls.push([name, input]);
      return answer;
    };
  return {
    calls,
    ssg: {
      queryClient: {},
      homeBlock: {
        getHomeBlocks: {
          prefetch: record('homeBlock.getHomeBlocks.prefetch'),
          fetch: record('homeBlock.getHomeBlocks.fetch', [COLLECTION]),
        },
        getHomeBlock: { prefetch: record('homeBlock.getHomeBlock.prefetch') },
      },
      event: { getAccess: { prefetch: record('event.getAccess.prefetch') } },
      hiddenPreferences: { getHidden: { prefetch: record('hiddenPreferences.getHidden') } },
    },
  };
}

const REQ = { url: '/', headers: {} };
const SESSION = { user: { id: 5 } };

async function visit(homeFirstBlockSsr: boolean) {
  hiddenPreferencesPrefetches.length = 0;
  const { ssg, calls } = recordingHelpers();
  const result = await page.getServerSideProps.resolver({
    ssg,
    ctx: { req: REQ },
    session: SESSION,
    features: { homeFirstBlockSsr },
  });
  return { result, calls };
}

describe("the home page's server props", () => {
  it('with homeFirstBlockSsr off: the two prefetches main makes, no block content, no seed', async () => {
    const { result, calls } = await visit(false);

    expect(calls).toEqual([
      ['homeBlock.getHomeBlocks.prefetch', {}],
      ['event.getAccess.prefetch', { event: 'treefarm2026' }],
    ]);
    expect(hiddenPreferencesPrefetches).toEqual([]);
    expect(result).toEqual({ props: {} });
  });

  it("with homeFirstBlockSsr on: the first block's content, the hidden preferences, a seed", async () => {
    const { result, calls } = await visit(true);

    expect(calls).toEqual([
      ['homeBlock.getHomeBlocks.fetch', {}],
      ['event.getAccess.prefetch', { event: 'treefarm2026' }],
      ['homeBlock.getHomeBlock.prefetch', { id: 14 }],
    ]);
    expect(hiddenPreferencesPrefetches).toHaveLength(1);
    expect(Object.keys(result.props)).toEqual(['homeShuffleSeed']);
    expect(Number.isInteger(result.props.homeShuffleSeed)).toBe(true);
  });

  it('with no page helpers (a client navigation): nothing prefetched, no seed', async () => {
    const result = await page.getServerSideProps.resolver({
      ssg: undefined,
      ctx: { req: REQ },
      session: SESSION,
      features: { homeFirstBlockSsr: true },
    });

    expect(result).toEqual({ props: {} });
  });
});
