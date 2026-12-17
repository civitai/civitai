import { createServerSideHelpers } from '@trpc/react-query/server';
import { dehydrate, hydrate, QueryClient } from '@tanstack/react-query';
import superjson from 'superjson';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as z from 'zod';
import { NsfwLevel } from '~/server/common/enums';
import { publicProcedure, router } from '~/server/trpc';
import { applyRequestBoardDomainColor } from '~/server/middleware.trpc';
import { getHomeBlockByIdInputSchema } from '~/server/schema/home-block.schema';
import { homeBlockContentInput } from '~/server/utils/home-page-ssr';
import { serverDomainMap } from '~/server/utils/server-domain';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { HomeBlockType } from '~/shared/utils/prisma/enums';

/**
 * A server render's prefetch is dehydrated under the input the CLIENT asks with, while the procedure
 * still reads the domain-capped levels.
 *
 * The middleware must cap a copy: the helpers' query key holds the caller's object.
 *
 * Runs the real public procedure chain behind the real server-side helpers; the procedure is a
 * stand-in that echoes the input it parsed. Nothing is mocked.
 */

const SFW = NsfwLevel.PG | NsfwLevel.PG13;
const EVERYTHING = allBrowsingLevelsFlag;

const probe = router({
  landingSpotlight: router({
    getCards: publicProcedure
      .input(z.looseObject({ surface: z.string(), browsingLevel: z.number().optional() }))
      .query(({ input }) => ({ served: input })),
  }),
  // `homeBlock.getHomeBlock`'s own input schema and request-domain middleware, in its order.
  homeBlock: router({
    getHomeBlock: publicProcedure
      .input(getHomeBlockByIdInputSchema)
      .use(applyRequestBoardDomainColor)
      .query(({ input }) => ({ served: input })),
  }),
});

/** Signed in, on a domain that does not show mature content: the cap is SFW. */
function helpers(host = 'example.test') {
  return createServerSideHelpers({
    router: probe,
    // The router is built with a transformer, so the helpers need one; this test reads the cache
    // through react-query's own dehydrate, so which one does not matter.
    transformer: superjson,
    ctx: {
      user: { id: 5 },
      acceptableOrigin: true,
      tokenScope: TokenScope.Full,
      apiKeyId: null,
      req: { headers: { host } },
      res: { setHeader: () => undefined },
      cache: { edgeTTL: 0 },
      features: { canViewNsfw: false },
      track: { action: vi.fn(() => Promise.resolve(true)) },
      ssr: true,
    } as never,
  });
}

/** What a client render's `trpc.landingSpotlight.getCards.useQuery(input)` looks up. */
const clientKey = (input: object) => [['landingSpotlight', 'getCards'], { input, type: 'query' }];

describe('a server prefetch through the domain cap', () => {
  it("is dehydrated under the client's key, and the client finds it without fetching", async () => {
    const ssg = helpers();
    const input = { surface: 'Models' };
    await ssg.landingSpotlight.getCards.prefetch(input);

    // The caller's object is not written to.
    expect(input).toEqual({ surface: 'Models' });

    const queries = ssg.queryClient.getQueryCache().getAll();
    expect(queries).toHaveLength(1);
    expect(queries[0].queryKey).toEqual(clientKey({ surface: 'Models' }));
    // The procedure still read the capped level.
    expect(queries[0].state.data).toEqual({ served: { surface: 'Models', browsingLevel: SFW } });

    // Hydrated into a client cache, the client's own key holds the seeded answer.
    const client = new QueryClient();
    hydrate(client, dehydrate(ssg.queryClient));
    expect(client.getQueryState(clientKey({ surface: 'Models' }))?.status).toBe('success');
    expect(client.getQueryData(clientKey({ surface: 'Models' }))).toEqual({
      served: { surface: 'Models', browsingLevel: SFW },
    });
  });

  it('keeps a level the client sent in the key, and serves it capped', async () => {
    const ssg = helpers();
    await ssg.landingSpotlight.getCards.prefetch({ surface: 'Models', browsingLevel: EVERYTHING });

    const [query] = ssg.queryClient.getQueryCache().getAll();
    expect(query.queryKey).toEqual(clientKey({ surface: 'Models', browsingLevel: EVERYTHING }));
    expect(query.state.data).toEqual({ served: { surface: 'Models', browsingLevel: SFW } });
  });
});

describe("the home page's first-block prefetch", () => {
  it("is dehydrated under the block component's { id }, though the procedure reads the domain", async () => {
    // A host the request-domain middleware resolves, so it has a domain to write. The test env
    // configures no domains; this sets one for this test and puts the map back after.
    const host = 'red.example.test';
    const before = serverDomainMap.red;
    serverDomainMap.red = { primary: host, aliases: [] };
    onTestFinished(() => {
      serverDomainMap.red = before;
    });
    const ssg = helpers(host);
    // A viewer's clone of a system block: the component reads the source's id (501).
    const input = homeBlockContentInput({
      id: 13,
      type: HomeBlockType.Feed,
      sourceId: 501,
      source: { userId: -1 },
    });
    await ssg.homeBlock.getHomeBlock.prefetch(input);

    const blockKey = [['homeBlock', 'getHomeBlock'], { input: { id: 501 }, type: 'query' }];
    const [query] = ssg.queryClient.getQueryCache().getAll();
    // Strict: a written `domain` (even undefined) in the key would be a different entry.
    expect(query.queryKey).toStrictEqual(blockKey);
    // The procedure did read the request's domain, so the middleware ran and wrote to its own copy.
    expect(query.state.data).toEqual({ served: { id: 501, domain: 'red' } });

    const client = new QueryClient();
    hydrate(client, dehydrate(ssg.queryClient));
    expect(client.getQueryState(blockKey)?.status).toBe('success');
  });
});
