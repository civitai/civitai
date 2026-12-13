import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Which generation-data query `/images/[imageId]` (and its page-data endpoint) prefetches, and through
 * what: `image.getGenerationData` always goes through the SSR prefetch via feed-go
 * (`prefetchGenerationDataForSsr`, default off: exactly the helper's `prefetch`), which decides itself
 * whether feed-go is asked (flag, viewer); `image.getPublicProcessData` (a signed-out viewer under
 * `generationDataRequiresLogin`) never does. The order the four prefetches start in is the page's
 * `trpcState` order, and a served answer's input gets the procedure middleware's in-place effect.
 */

const calls = vi.hoisted(() => ({ order: [] as string[] }));
const wrapper = vi.hoisted(() => ({
  generationData: vi.fn(async (_args: Record<string, unknown>) => undefined),
  hidden: vi.fn(async () => undefined),
}));
vi.mock('~/server/trpc/feed-go-ssr-prefetch', () => ({
  prefetchGenerationDataForSsr: (args: Record<string, unknown>) => {
    calls.order.push('image.getGenerationData (feed-go wrapper)');
    return wrapper.generationData(args);
  },
  prefetchHiddenPreferencesForSsr: () => {
    calls.order.push('hiddenPreferences.getHidden');
    return wrapper.hidden();
  },
}));

const { startImageDetailPageData, applyImageDetailInputEffect } = await import(
  '~/server/page-data/image-detail'
);

function fakeSsg() {
  const spy = (name: string) =>
    vi.fn(async () => {
      calls.order.push(name);
      return null;
    });
  return {
    image: {
      get: { fetch: spy('image.get') },
      getContestCollectionDetails: { fetch: spy('image.getContestCollectionDetails') },
      getPublicProcessData: { prefetch: spy('image.getPublicProcessData') },
      getGenerationData: { prefetch: spy('image.getGenerationData (direct)') },
    },
  };
}

const req = { url: '/images/77', headers: { host: 'civitai.example' } };
const signedIn = { user: { id: 4271, isModerator: false } } as never;

function start(opts: {
  session: unknown;
  requiresLogin: boolean;
  deferred?: boolean;
  ssg?: ReturnType<typeof fakeSsg>;
}) {
  const ssg = opts.ssg ?? fakeSsg();
  const features = { generationDataRequiresLogin: opts.requiresLogin };
  const started = startImageDetailPageData({
    ctx: { params: { imageId: '77' }, req },
    ssg: ssg as never,
    session: opts.session as never,
    deferred: opts.deferred,
    features,
  });
  return { ssg, started, features };
}

beforeEach(() => {
  calls.order.length = 0;
  wrapper.generationData.mockClear();
  wrapper.hidden.mockClear();
});

describe('the image page prefetches its generation data through the feed-go wrapper', () => {
  it.each([
    ['signed in, generationDataRequiresLogin on', signedIn, true],
    ['signed in, generationDataRequiresLogin off', signedIn, false],
    // The wrapper itself never asks feed-go for a signed-out viewer (skipped_viewer).
    ['signed out, generationDataRequiresLogin off', null, false],
  ] as const)('%s: image.getGenerationData, via the wrapper', async (_, session, requiresLogin) => {
    const { ssg, started } = start({ session, requiresLogin });
    expect('result' in started).toBe(true);
    expect(wrapper.generationData).toHaveBeenCalledTimes(1);
    const args = wrapper.generationData.mock.calls[0][0];
    expect(args.ssg).toBe(ssg);
    expect(args.req).toBe(req);
    expect(args.session).toBe(session);
    expect(args.input).toEqual({ id: 77 });
    expect(typeof args.onServed).toBe('function');
    expect(ssg.image.getGenerationData.prefetch).not.toHaveBeenCalled();
    expect(ssg.image.getPublicProcessData.prefetch).not.toHaveBeenCalled();
    // The page's trpcState order: image.get, the generation data, the contest details, the hidden
    // preferences (the contest details are read signed in only).
    expect(calls.order.slice(0, 2)).toEqual([
      'image.get',
      'image.getGenerationData (feed-go wrapper)',
    ]);
    expect(calls.order[calls.order.length - 1]).toBe('hiddenPreferences.getHidden');
  });

  it('signed out under generationDataRequiresLogin: image.getPublicProcessData, never the wrapper', () => {
    const { ssg } = start({ session: null, requiresLogin: true });
    expect(ssg.image.getPublicProcessData.prefetch).toHaveBeenCalledWith({ id: 77 });
    expect(wrapper.generationData).not.toHaveBeenCalled();
    expect(ssg.image.getGenerationData.prefetch).not.toHaveBeenCalled();
  });

  it('deferred (the ssrSignedInSkipPrefetchImages skip arm): no generation data at all', () => {
    const { ssg } = start({ session: signedIn, requiresLogin: false, deferred: true });
    expect(wrapper.generationData).not.toHaveBeenCalled();
    expect(ssg.image.getGenerationData.prefetch).not.toHaveBeenCalled();
    expect(ssg.image.getPublicProcessData.prefetch).not.toHaveBeenCalled();
  });

  it('no helpers: nothing is prefetched', () => {
    startImageDetailPageData({
      ctx: { params: { imageId: '77' }, req },
      session: signedIn,
      features: {},
    });
    expect(wrapper.generationData).not.toHaveBeenCalled();
  });

  it("onServed writes the input the page passed, as the procedure's middleware would", () => {
    start({ session: signedIn, requiresLogin: false });
    const args = wrapper.generationData.mock.calls[0][0] as {
      input: Record<string, unknown>;
      onServed: () => void;
    };
    expect(args.input).toEqual({ id: 77 });
    args.onServed();
    // A domain without mature content (no canViewNsfw) caps a signed-in viewer to the SFW levels.
    const capped = { id: 77 } as Record<string, unknown>;
    applyImageDetailInputEffect(capped, { req, session: signedIn, features: {} });
    expect(args.input).toEqual(capped);
    expect(typeof capped.browsingLevel).toBe('number');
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

  it('leaves a signed-in viewer’s input alone where mature content is shown (no cap)', () => {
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
