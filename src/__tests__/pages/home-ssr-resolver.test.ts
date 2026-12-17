import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { resolveHomePageProps } from '~/server/utils/home-page-ssr';

// A viewer's own collection block: the first block of cards, read by its own id.
const COLLECTION = { id: 14, type: 'Collection', metadata: { collection: { id: 9 } } };
const REQ = { url: '/', headers: {} };
const SESSION = { user: { id: 5 } };
const SEED = 424242;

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
      queryClient: new QueryClient(),
      homeBlock: {
        getHomeBlocks: {
          prefetch: record('homeBlock.getHomeBlocks.prefetch'),
          fetch: record('homeBlock.getHomeBlocks.fetch', [COLLECTION]),
        },
        getHomeBlock: {
          fetch: record('homeBlock.getHomeBlock.fetch', null),
          queryOptions: (input: unknown) => ({ queryKey: ['homeBlock.getHomeBlock', input] }),
        },
      },
      event: { getAccess: { prefetch: record('event.getAccess.prefetch') } },
      hiddenPreferences: { getHidden: { prefetch: record('hiddenPreferences.getHidden') } },
    },
  };
}

async function visit(homeFirstBlockSsr: boolean) {
  const { ssg, calls } = recordingHelpers();
  const hiddenPreferences: unknown[] = [];
  const result = await resolveHomePageProps(
    ssg as never,
    { req: REQ as never, session: SESSION as never, features: { homeFirstBlockSsr } },
    {
      prefetchHiddenPreferences: async ({ req, session }) => {
        hiddenPreferences.push({ req, session });
      },
      newSeed: () => SEED,
    }
  );
  return { result, calls, hiddenPreferences };
}

describe("the home page's server props", () => {
  it('with homeFirstBlockSsr off: the two prefetches main makes, no block content, no seed', async () => {
    const { result, calls, hiddenPreferences } = await visit(false);

    expect(calls).toEqual([
      ['homeBlock.getHomeBlocks.prefetch', {}],
      ['event.getAccess.prefetch', { event: 'treefarm2026' }],
    ]);
    expect(hiddenPreferences).toEqual([]);
    expect(result).toEqual({ props: {} });
  });

  it("with homeFirstBlockSsr on: the first block's content, the viewer's hidden preferences, a seed", async () => {
    const { result, calls, hiddenPreferences } = await visit(true);

    expect(calls).toEqual([
      ['homeBlock.getHomeBlocks.fetch', {}],
      ['event.getAccess.prefetch', { event: 'treefarm2026' }],
      ['homeBlock.getHomeBlock.fetch', { id: 14 }],
    ]);
    expect(hiddenPreferences).toEqual([{ req: REQ, session: SESSION }]);
    expect(result).toEqual({ props: { homeShuffleSeed: SEED } });
  });

  it('with no page helpers (a client navigation): nothing prefetched, no seed', async () => {
    const result = await resolveHomePageProps(undefined, {
      req: REQ as never,
      session: SESSION as never,
      features: { homeFirstBlockSsr: true },
    });

    expect(result).toEqual({ props: {} });
  });
});
