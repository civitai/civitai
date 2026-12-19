import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { LoadedPage } from './model-page-shell-hero.harness';
import * as F from './model-page-fixture';
import {
  HERO_URL,
  carouselImageRequests,
  carouselQueries,
  loadModelPage,
  parse,
  pictures,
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
