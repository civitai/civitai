import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { getQueryKey } from '@trpc/react-query';
import { queryClient, trpc } from '~/utils/trpc';
import type { LoadedPage } from './model-page-shell-hero.harness';
import * as F from './model-page-fixture';
import {
  HERO_URL,
  carouselImageRequests,
  carouselQueries,
  loadModelPage,
  parse,
  pictures,
  procedureQueries,
} from './model-page-shell-hero.harness';

/**
 * `/models/[id]`'s `ssrModelShellHero` shell (`ssrSignedInSkipPrefetch`'s `skip` arm with the flag
 * on), from server HTML through hydration to the mounted page, with the real page under the app's
 * real providers and tRPC client (`model-page-shell-hero.harness.tsx`; only the network is
 * scripted, and only the page module's server-only getServerSideProps graph is stubbed).
 *
 * - With `shellHero`: the server HTML has the first carousel picture (the page's most common
 *   largest paint) and no loader, and that `<img>` is byte for byte the one the full server render
 *   puts in its first slide — the full page's `src`, `srcset`, `sizes`, `loading` and
 *   `fetchpriority`. It hydrates with no mismatch, and the mounted page keeps the same node.
 * - Without it (`ssrModelShellHero` off): the loader shell, as before — no picture.
 *
 * Where the picture's box is, and that it does not move, is measured under the real cascade in
 * `model-page-shell-hero.layoutShift.geometry.test.tsx`.
 */

// The page module's getServerSideProps graph (server-only; Next strips it from client builds).
// Here, not in the harness: the own-module mock ratchet scans only test files.
vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: () => async () => ({ props: {} }),
}));
vi.mock('~/server/page-data/model-detail', () => ({ resolveModelDetailPageData: vi.fn() }));

/** PageLoader's root: the loader the page renders in place of its content. */
const PAGE_LOADER = '.absolute.inset-0.flex.items-center.justify-center.gap-4';

let loaded: LoadedPage[] = [];
// A desktop: the request's user agent (`initialMobile: false`) and the measured width agree, so
// the carousel stays in the main column once measured (a phone is the geometry test's).
beforeEach(async () => {
  await page.viewport(1280, 900);
});
afterEach(() => {
  for (const p of loaded) p.unmount();
  loaded = [];
});

async function load(...args: Parameters<typeof loadModelPage>) {
  const p = await loadModelPage(...args);
  loaded.push(p);
  return p;
}

describe('model page — ssrModelShellHero shell', () => {
  test('the server HTML is the first carousel picture, exactly as the full page renders it, and no loader', async () => {
    const shell = parse(
      (await load({ deferredSsr: true, shellHero: true, initialMobile: false })).html
    );
    const full = parse((await load({ deferredSsr: false, initialMobile: false })).html);

    // Positive control: the full server render has the first picture, and only the first (the
    // others render once the carousel has measured which slides are in view).
    const [fullHero, ...fullRest] = pictures(full);
    expect(fullHero?.getAttribute('src')).toContain(HERO_URL);
    expect(fullRest).toEqual([]);

    const [hero, ...rest] = pictures(shell);
    expect(hero, 'no carousel picture in the shell').toBeDefined();
    expect(rest).toEqual([]);
    expect(hero.getAttribute('src')).toContain(HERO_URL);
    // The full page's own <img>: the same src, srcset, sizes, loading and fetchpriority.
    expect(hero.outerHTML).toBe(fullHero.outerHTML);
    expect(shell.querySelector(PAGE_LOADER)).toBeNull();
  });

  test('it hydrates with no mismatch, and the mounted page keeps the same <img>', async () => {
    let serverHero: HTMLImageElement | undefined;
    const loadedPage = await load(
      { deferredSsr: true, shellHero: true, initialMobile: false },
      (host) => {
        serverHero = pictures(host)[0];
      }
    );

    expect(serverHero).toBeDefined();
    expect(loadedPage.hydrationErrors).toEqual([]);
    expect(pictures(loadedPage.host)[0]).toBe(serverHero);
  });

  test("the client never asks for the carousel's images: the server's prefetch is under its key", async () => {
    const loadedPage = await load({ deferredSsr: true, shellHero: true, initialMobile: false });

    // The cache, not a quiet window: the page has mounted, so the carousel's query has its entry.
    // It reads the seeded entry, and only that one: a client key that differed from the server's
    // in any filter would be a second entry here, whether or not its request had gone out yet;
    // a refetch of the seeded one would be in flight or have rewritten its data.
    expect(loadedPage.carouselSeededAt).toBeGreaterThan(0);
    expect(carouselQueries()).toEqual([
      {
        input: F.CAROUSEL_SERVER_INPUT,
        dataUpdatedAt: loadedPage.carouselSeededAt,
        fetchStatus: 'idle',
        observers: expect.any(Number),
      },
    ]);
    expect(
      carouselQueries()[0].observers,
      'nothing on the page reads the seeded entry'
    ).toBeGreaterThan(0);

    // And none went out over the wire. The matcher's positive control is the loader-shell case
    // below, where the client does ask for the carousel.
    expect(loadedPage.wire.callsTo('image.getInfinite')).toEqual([]);
    expect(carouselImageRequests(loadedPage.wire)).toEqual([]);
  });

  test('ssrModelShellHero off: the loader shell, with no picture, as before', async () => {
    const loadedPage = await load({ deferredSsr: true, initialMobile: false });

    expect(parse(loadedPage.html).querySelectorAll(PAGE_LOADER)).toHaveLength(1);
    expect(pictures(parse(loadedPage.html))).toEqual([]);
    expect(loadedPage.hydrationErrors).toEqual([]);
    // Control for `pictures`: the mounted page does have the first picture, once the client's own
    // carousel request (nothing prefetched it) has been answered.
    await expect.poll(() => pictures(loadedPage.host)[0]?.getAttribute('src')).toContain(HERO_URL);
    // Control for `carouselImageRequests`: here the client does ask for the carousel.
    expect(carouselImageRequests(loadedPage.wire).length).toBeGreaterThan(0);
  });
});

/**
 * Two of the page's client queries go out only when the page can read the answer: the viewer's
 * `common.getEntityAccess` for a version behind a live paid-access gate (the permission hook reads
 * it nowhere else), and `model.getCollectionShowcase` for a model that names a showcase collection
 * (the procedure answers null otherwise, and the accordion needs the id). Neither is in the cache
 * the server leaves here, so whatever the client asks for goes over the wire.
 */
describe('model page — client queries that cannot change the page are not sent', () => {
  const SELECTED = F.VERSION_IDS[0];
  const ACCESS_INPUT = { entityId: [SELECTED], entityType: 'ModelVersion' };

  /** The fixture model with the selected version's paid-access gate and the model's meta set. */
  const modelWith = ({
    paidAccess,
    meta,
  }: {
    paidAccess: { endsAt: Date | null } | null;
    meta: Record<string, unknown>;
  }) =>
    ({
      ...F.MODEL,
      meta,
      modelVersions: F.MODEL.modelVersions.map((v) =>
        v.id === SELECTED
          ? {
              ...v,
              paidAccess: paidAccess && {
                ...paidAccess,
                timeframeDays: 7,
                terms: { download: { price: 500 }, generation: { price: 200, trialLimit: 0 } },
                sale: null,
              },
            }
          : v
      ),
    } as unknown as typeof F.MODEL);

  /** The selected version's download links, rendered only once its access is not loading. */
  const downloadLinks = (host: HTMLElement) =>
    host.querySelectorAll(`a[href^="/api/download/models/${SELECTED}"]`).length;

  test('an ungated version of a model with no showcase sends neither, and its download is not held', async () => {
    const loadedPage = await load({ deferredSsr: false, initialMobile: false }, undefined, {
      model: modelWith({ paidAccess: null, meta: {} }),
    });

    // Not a quiet window: the page has mounted, so each hook's query has its cache entry. A
    // disabled one is idle with no data; an enabled one would be fetching or answered.
    expect(procedureQueries(['common', 'getEntityAccess'])).toEqual([
      {
        input: ACCESS_INPUT,
        status: 'pending',
        fetchStatus: 'idle',
        observers: expect.any(Number),
      },
    ]);
    expect(procedureQueries(['model', 'getCollectionShowcase'])).toEqual([
      {
        input: { id: F.MODEL_ID },
        status: 'pending',
        fetchStatus: 'idle',
        observers: expect.any(Number),
      },
    ]);
    expect(procedureQueries(['common', 'getEntityAccess'])[0].observers).toBeGreaterThan(0);
    expect(procedureQueries(['model', 'getCollectionShowcase'])[0].observers).toBeGreaterThan(0);
    expect(loadedPage.wire.callsTo('common.getEntityAccess')).toEqual([]);
    expect(loadedPage.wire.callsTo('model.getCollectionShowcase')).toEqual([]);

    // A disabled query is not loading, so the download links (withheld while access loads) render.
    // Invariant guard: before the gate they rendered too, once the access answer arrived.
    await expect.poll(() => downloadLinks(loadedPage.host)).toBeGreaterThan(0);
  });

  test('an ended timed gate is no gate: entity access is not sent', async () => {
    const loadedPage = await load({ deferredSsr: false, initialMobile: false }, undefined, {
      model: modelWith({
        paidAccess: { endsAt: new Date('2020-01-01T00:00:00.000Z') },
        meta: {},
      }),
    });

    expect(procedureQueries(['common', 'getEntityAccess'])).toEqual([
      {
        input: ACCESS_INPUT,
        status: 'pending',
        fetchStatus: 'idle',
        observers: expect.any(Number),
      },
    ]);
    expect(loadedPage.wire.callsTo('common.getEntityAccess')).toEqual([]);
  });

  test('a live gate and a showcase collection: both are sent, with the inputs the server prefetches', async () => {
    const loadedPage = await load({ deferredSsr: false, initialMobile: false }, undefined, {
      model: modelWith({ paidAccess: { endsAt: null }, meta: { showcaseCollectionId: 5501 } }),
    });

    await expect
      .poll(() => loadedPage.wire.callsTo('common.getEntityAccess').map((c) => c.input))
      // The client's links add the viewer's `authed` to the wire input.
      .toContainEqual(expect.objectContaining(ACCESS_INPUT));
    await expect
      .poll(() => loadedPage.wire.callsTo('model.getCollectionShowcase').map((c) => c.input))
      .toContainEqual(expect.objectContaining({ id: F.MODEL_ID }));
    // The showcase accordion renders from the answer.
    await expect.poll(() => loadedPage.host.textContent).toContain(F.SHOWCASE_COLLECTION_NAME);
  });
});

describe("model page — the signed-in viewer's model state is one request", () => {
  const REVIEW = {
    id: 7701,
    modelId: F.MODEL_ID,
    modelVersionId: F.VERSION_IDS[0],
    recommended: true,
    details: null,
    createdAt: new Date('2026-01-02T00:00:00Z'),
    exclude: false,
  };
  const STATE = {
    resourceReviews: [REVIEW],
    engagedModelVersions: { Notify: [F.VERSION_IDS[1]], Downloaded: [F.VERSION_IDS[0]] },
  };
  // `model.getViewerState`'s reply: each read's answer, or the error it failed with.
  const REPLY = {
    resourceReviews: { status: 'ok', data: STATE.resourceReviews },
    engagedModelVersions: { status: 'ok', data: STATE.engagedModelVersions },
  };
  // The keys every reader and optimistic update of the two reads uses.
  const reviewsKey = getQueryKey(
    trpc.resourceReview.getUserResourceReview,
    { modelId: F.MODEL_ID },
    'query'
  );
  const engagedKey = getQueryKey(trpc.user.getEngagedModelVersions, { id: F.MODEL_ID }, 'query');

  test('sends model.getViewerState once, neither of the two reads, and fills both reads from it', async () => {
    const loadedPage = await load(
      { deferredSsr: true, shellHero: true, initialMobile: false },
      undefined,
      {
        responses: { 'model.getViewerState': () => REPLY },
      }
    );

    await expect
      .poll(() => queryClient.getQueryData(engagedKey))
      .toEqual(STATE.engagedModelVersions);
    expect(queryClient.getQueryData(reviewsKey)).toEqual(STATE.resourceReviews);
    expect(loadedPage.wire.callsTo('model.getViewerState')).toEqual([
      // `authed` is the signed-in marker the app's link adds to every input (see `~/utils/trpc`).
      {
        path: 'model.getViewerState',
        type: 'query',
        input: { modelId: F.MODEL_ID, authed: true },
      },
    ]);
    expect(loadedPage.wire.callsTo('resourceReview.getUserResourceReview')).toEqual([]);
    expect(loadedPage.wire.callsTo('user.getEngagedModelVersions')).toEqual([]);

    // The page's own readers of the two keys are mounted on the filled entries, and idle: a reader
    // of a key that holds data under `staleTime: Infinity` sends nothing.
    for (const path of [
      ['resourceReview', 'getUserResourceReview'],
      ['user', 'getEngagedModelVersions'],
    ] as [string, string][]) {
      const [entry, ...rest] = procedureQueries(path);
      expect(rest).toEqual([]);
      expect(entry).toMatchObject({ status: 'success', fetchStatus: 'idle' });
      expect(entry.observers).toBeGreaterThan(0);
    }
    // Still none after a further beat.
    await new Promise((r) => setTimeout(r, 300));
    expect(loadedPage.wire.callsTo('resourceReview.getUserResourceReview')).toEqual([]);
    expect(loadedPage.wire.callsTo('user.getEngagedModelVersions')).toEqual([]);
  });

  test('if model.getViewerState fails, the page sends the two reads itself, as before', async () => {
    const loadedPage = await load(
      { deferredSsr: true, shellHero: true, initialMobile: false },
      undefined,
      {
        responses: {
          'model.getViewerState': () => Promise.reject(new Error('viewer state down')),
          'resourceReview.getUserResourceReview': () => STATE.resourceReviews,
          'user.getEngagedModelVersions': () => STATE.engagedModelVersions,
        },
      }
    );

    // Not retried: the two reads are the fallback, and they retry as usual.
    await expect
      .poll(() => loadedPage.wire.callsTo('user.getEngagedModelVersions').map((c) => c.input), {
        timeout: 8000,
      })
      .toEqual([{ id: F.MODEL_ID, authed: true }]);
    await expect
      .poll(() =>
        loadedPage.wire.callsTo('resourceReview.getUserResourceReview').map((c) => c.input)
      )
      .toEqual([{ modelId: F.MODEL_ID, authed: true }]);
    await expect.poll(() => queryClient.getQueryData(reviewsKey)).toEqual(STATE.resourceReviews);
    expect(queryClient.getQueryData(engagedKey)).toEqual(STATE.engagedModelVersions);
    expect(loadedPage.wire.callsTo('model.getViewerState')).toHaveLength(1);
  });

  test('if one half of model.getViewerState failed, only that read is sent; the other is seeded', async () => {
    const loadedPage = await load(
      { deferredSsr: true, shellHero: true, initialMobile: false },
      undefined,
      {
        responses: {
          'model.getViewerState': () => ({
            resourceReviews: { status: 'error', code: 'INTERNAL_SERVER_ERROR' },
            engagedModelVersions: { status: 'ok', data: STATE.engagedModelVersions },
          }),
          'resourceReview.getUserResourceReview': () => STATE.resourceReviews,
          'user.getEngagedModelVersions': () => STATE.engagedModelVersions,
        },
      }
    );

    await expect
      .poll(() =>
        loadedPage.wire.callsTo('resourceReview.getUserResourceReview').map((c) => c.input)
      )
      .toEqual([{ modelId: F.MODEL_ID, authed: true }]);
    await expect.poll(() => queryClient.getQueryData(reviewsKey)).toEqual(STATE.resourceReviews);
    expect(queryClient.getQueryData(engagedKey)).toEqual(STATE.engagedModelVersions);
    await new Promise((r) => setTimeout(r, 300));
    expect(loadedPage.wire.callsTo('model.getViewerState')).toHaveLength(1);
    expect(loadedPage.wire.callsTo('user.getEngagedModelVersions')).toEqual([]);
  });
});
