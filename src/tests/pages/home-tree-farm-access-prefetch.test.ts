import { describe, expect, it, vi } from 'vitest';
import type * as Trpc from '~/utils/trpc';

/**
 * The home page's server render prefetches the viewer's Tree Farm access, under the key the home
 * block's `useTreeFarmAccess` reads.
 *
 * The Tree Farm home block renders its banner (`TreeFarmHomeHeader`, often the page's largest
 * paint) only once `event.getAccess` says the viewer may read the event. Unprefetched, the server
 * render has no banner and its `priority` image is requested only after hydration. A prefetch
 * under any other input is a cache miss, which is the same as no prefetch.
 */

// Lives outside `src/pages/` because a test file there is a route to `next build`.

const access = vi.hoisted(() => ({ hookInputs: [] as unknown[] }));

vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: (config: unknown) => config,
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: (await import('../../../test/trpcProxyStub')).makeTrpcProxy({
    'event.getAccess': {
      useQuery: (input: unknown) => {
        access.hookInputs.push(input);
        return { data: undefined, isLoading: true };
      },
    },
  }),
}));

const { getServerSideProps } = (await import('~/pages/index')) as unknown as {
  getServerSideProps: { resolver: (args: unknown) => Promise<unknown> };
};
const { useTreeFarmAccess } = await import('~/components/Events/TreeFarm/tree-farm.data');

/** An `ssg` that records `<router>.<procedure>` and the input of every prefetch. */
function inputRecordingSsg() {
  const prefetched: [string, unknown][] = [];
  const ssg = new Proxy(
    {},
    {
      get: (_t, router: string) =>
        new Proxy(
          {},
          {
            get: (_t2, proc: string) => ({
              prefetch: async (input: unknown) => {
                prefetched.push([`${router}.${proc}`, input]);
              },
            }),
          }
        ),
    }
  );
  return { ssg, prefetched };
}

// The literal, not the shared constant: the test pins what both sides send.
const TREE_FARM_ACCESS = { event: 'treefarm2026' };

describe('home page getServerSideProps', () => {
  it("prefetches the viewer's Tree Farm access alongside the home blocks", async () => {
    const { ssg, prefetched } = inputRecordingSsg();

    const result = await getServerSideProps.resolver({ ssg, ctx: {} });

    expect(result).toEqual({ props: {} });
    expect(prefetched).toEqual([
      ['homeBlock.getHomeBlocks', {}],
      ['event.getAccess', TREE_FARM_ACCESS],
    ]);
  });

  it('prefetches nothing without query helpers (a client-side navigation)', async () => {
    expect(await getServerSideProps.resolver({ ssg: undefined, ctx: {} })).toEqual({ props: {} });
  });
});

describe('useTreeFarmAccess', () => {
  it('asks event.getAccess with exactly the input the home page prefetched', () => {
    access.hookInputs = [];

    useTreeFarmAccess();

    expect(access.hookInputs).toEqual([TREE_FARM_ACCESS]);
  });
});
