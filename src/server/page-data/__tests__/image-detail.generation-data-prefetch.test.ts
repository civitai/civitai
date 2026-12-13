import { createServerSideHelpers } from '@trpc/react-query/server';
import { initTRPC } from '@trpc/server';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

/**
 * Which generation-data query `/images/[imageId]` (and its page-data endpoint) prefetches, and through
 * what, end to end through the process's SSR prefetch via feed-go (`FEED_GO_SHADOW_URL` set, the
 * `feed-go-ssr-prefetch-generation-data` flag on, feed-go's answer faked at `fetch`):
 *
 *  - a signed-in non-moderator page asks feed-go's `image.getGenerationData` serve endpoint with its own
 *    viewer, and a served answer is seeded with the procedure middleware's in-place effect on its
 *    input (the query key the real resolver's run would leave);
 *  - a signed-out page under `generationDataRequiresLogin` prefetches `image.getPublicProcessData`, and
 *    never asks feed-go;
 *  - the four prefetches dehydrate in the page's `trpcState` order.
 *
 * Only the flag evaluator (a boundary module) and `fetch` are faked; the procedures are a stand-in
 * router behind the real server-side helpers.
 */

const FLAG = 'feed-go-ssr-prefetch-generation-data';
const flags = vi.hoisted(() => ({ on: new Set<string>() }));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return { ...actual, isFliptSync: (flag: string) => flags.on.has(flag) };
});

const { startImageDetailPageData, applyImageDetailInputEffect } = await import(
  '~/server/page-data/image-detail'
);
const { resetFeedGoSsrPrefetchForTests } = await import('~/server/trpc/feed-go-ssr-prefetch');

const resolved: string[] = [];
const genData = () => ({ type: 'image', onSite: false, meta: { prompt: 'p' }, resources: [] });
const t = initTRPC.create({ transformer: superjson });
const q = <T>(name: string, value: () => T) =>
  t.procedure
    .input((raw: unknown) => raw as Record<string, unknown>)
    .query(() => {
      resolved.push(name);
      return value();
    });
const router = t.router({
  image: t.router({
    get: q('image.get', () => ({ id: 77, nsfwLevel: 1 })),
    getContestCollectionDetails: q('image.getContestCollectionDetails', () => ({
      collectionItems: [],
    })),
    getPublicProcessData: q('image.getPublicProcessData', () => ({ process: 'txt2img' })),
    getGenerationData: q('image.getGenerationData', genData),
  }),
  hiddenPreferences: t.router({
    getHidden: t.procedure.query(() => {
      resolved.push('hiddenPreferences.getHidden');
      return { hiddenImages: [] };
    }),
  }),
});
const newSsg = () => createServerSideHelpers({ router, ctx: {}, transformer: superjson });

const fetchMock = vi.fn<typeof fetch>();
const served = (value: unknown) =>
  new Response(JSON.stringify(superjson.serialize(value)), {
    status: 200,
    headers: { 'x-feed-go-served': 'go', 'content-type': 'application/json' },
  });

const req = { url: '/images/77', headers: { host: 'civitai.example' } };
const signedIn = { user: { id: 4271, isModerator: false } } as never;

let previousUrl: string | undefined;
beforeAll(() => {
  previousUrl = process.env.FEED_GO_SHADOW_URL;
  process.env.FEED_GO_SHADOW_URL = 'http://feed-go.test:9090';
  vi.stubGlobal('fetch', fetchMock);
});
afterAll(() => {
  if (previousUrl === undefined) delete process.env.FEED_GO_SHADOW_URL;
  else process.env.FEED_GO_SHADOW_URL = previousUrl;
  vi.unstubAllGlobals();
  resetFeedGoSsrPrefetchForTests();
});
beforeEach(() => {
  resetFeedGoSsrPrefetchForTests();
  resolved.length = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => served(genData()));
  flags.on = new Set([FLAG]);
});

async function render(opts: {
  session: unknown;
  features: Record<string, boolean>;
  deferred?: boolean;
}) {
  const ssg = newSsg();
  const started = startImageDetailPageData({
    ctx: { params: { imageId: '77' }, req },
    ssg: ssg as never,
    session: opts.session as never,
    deferred: opts.deferred,
    features: opts.features,
  });
  if ('notFound' in started) throw new Error('not found');
  await started.result;
  const queries = ssg.queryClient.getQueryCache().getAll();
  return { ssg, queries, keys: queries.map((x) => (x.queryKey as [string[]])[0].join('.')) };
}

const genCalls = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/image.getGenerationData'));

describe("the image page's generation data, through the SSR prefetch via feed-go", () => {
  it.each([
    ['generationDataRequiresLogin on', true],
    ['generationDataRequiresLogin off', false],
  ] as const)(
    'signed in (%s): feed-go answers, with the page viewer, in trpcState order',
    async (_, requiresLogin) => {
      const { queries, keys } = await render({
        session: signedIn,
        features: { generationDataRequiresLogin: requiresLogin, canViewNsfw: true },
      });
      expect(genCalls()).toHaveLength(1);
      const body = JSON.parse(String(genCalls()[0][1]?.body));
      expect(body.input).toBe('{"json":{"id":77}}');
      expect(body.headers['x-feed-go-ssr-viewer']).toBe('4271');
      // feed-go's answer seeded the state: Node's resolver did not run for it.
      expect(resolved).not.toContain('image.getGenerationData');
      expect(keys).toEqual([
        'image.get',
        'image.getGenerationData',
        'image.getContestCollectionDetails',
        'hiddenPreferences.getHidden',
      ]);
      expect(queries[1].state.data).toEqual(genData());
    }
  );

  it("a served answer's input gets the middleware's in-place effect (a capped domain's level)", async () => {
    const { queries } = await render({ session: signedIn, features: { canViewNsfw: false } });
    expect(genCalls()).toHaveLength(1);
    const key = queries[1].queryKey as [string[], { input: Record<string, unknown> }];
    const expected = { id: 77 };
    applyImageDetailInputEffect(expected, { req, session: signedIn, features: {} });
    expect(key[1].input).toEqual(expected);
    expect(key[1].input.browsingLevel).toBe(3);
  });

  it("a hand-back runs Node's resolver, which sees the page's own input", async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(null, {
          status: 204,
          headers: {
            'x-feed-go-served': 'node',
            'x-feed-go-handback-reason': 'generation-data-on-site',
          },
        })
    );
    const { queries } = await render({ session: signedIn, features: { canViewNsfw: true } });
    expect(resolved).toContain('image.getGenerationData');
    expect(queries[1].state.data).toEqual(genData());
  });

  it('signed out under generationDataRequiresLogin: image.getPublicProcessData, feed-go never asked', async () => {
    const { keys } = await render({
      session: null,
      features: { generationDataRequiresLogin: true },
    });
    expect(genCalls()).toHaveLength(0);
    expect(keys).toContain('image.getPublicProcessData');
    expect(keys).not.toContain('image.getGenerationData');
  });

  it("signed out without the login gate: Node's resolver, feed-go never asked (skipped_viewer)", async () => {
    const { keys } = await render({
      session: null,
      features: { generationDataRequiresLogin: false },
    });
    expect(genCalls()).toHaveLength(0);
    expect(keys).toContain('image.getGenerationData');
    expect(resolved).toContain('image.getGenerationData');
  });

  it("the flag off: Node's resolver, feed-go never asked", async () => {
    flags.on = new Set();
    await render({ session: signedIn, features: { canViewNsfw: true } });
    expect(genCalls()).toHaveLength(0);
    expect(resolved).toContain('image.getGenerationData');
  });

  it('deferred (the ssrSignedInSkipPrefetchImages skip arm): no generation data at all', async () => {
    const { keys } = await render({ session: signedIn, features: {}, deferred: true });
    expect(genCalls()).toHaveLength(0);
    expect(keys).not.toContain('image.getGenerationData');
    expect(keys).not.toContain('image.getPublicProcessData');
  });
});

describe('applyImageDetailInputEffect (the middleware effect a served answer replays)', () => {
  it('holds the levels to the domain cap where mature content is not shown', () => {
    const input = { id: 1 } as Record<string, unknown>;
    applyImageDetailInputEffect(input, {
      req,
      session: signedIn,
      features: { canViewNsfw: false },
    });
    expect(input).toEqual({ id: 1, browsingLevel: 3 });
  });

  it("leaves a signed-in viewer's input alone where mature content is shown (no cap)", () => {
    const input = { id: 1 } as Record<string, unknown>;
    applyImageDetailInputEffect(input, { req, session: signedIn, features: { canViewNsfw: true } });
    expect(input).toEqual({ id: 1 });
  });

  it('a request with no host is held to PG', () => {
    const input = { id: 1 } as Record<string, unknown>;
    applyImageDetailInputEffect(input, {
      req: { headers: {} },
      session: signedIn,
      features: { canViewNsfw: true },
    });
    expect(input).toEqual({ id: 1, browsingLevel: 1 });
  });
});
