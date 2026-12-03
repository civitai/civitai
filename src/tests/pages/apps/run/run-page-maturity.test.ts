import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as ServerDomain from '~/server/utils/server-domain';
import { dbMock } from '~/__tests__/mocks/db.mock';
// Module scope, not a test body: from a body this transform is charged to one test's 60s
// budget. See vitest.config.mts.
import '~/pages/apps/run/[slug]/[[...path]]';

/**
 * NSFW-APP-RED-ONLY — run-page SSR gate (`/apps/run/<slug>`).
 *
 * A mature (r/x) page app 404s when the request host is not red-capable; SFW
 * apps render on any host; mature apps render on civitai.red. We mock
 * `createServerSideProps` to capture the resolver (so we can invoke it with a
 * controlled `ctx`/`features`), the registry resolve, and the host gate helper.
 *
 * NOTE: this test lives under `src/tests/` (NOT co-located under `src/pages/`).
 * Next treats every file under `pages/` as a route needing a default export, so
 * a `*.test.ts` there fails `next build`'s route-type validator (tsc/vitest do
 * not catch it). Page modules are imported via the `~/pages/...` alias, matching
 * the rest of `src/tests/api/**`.
 */

const { capturedResolver } = vi.hoisted(() => ({
  capturedResolver: { fn: null as null | ((c: any) => Promise<any>) },
}));

vi.mock('~/server/utils/server-side-helpers', () => ({
  // Capture the resolver passed by the page so the test can invoke it directly.
  createServerSideProps: (opts: { resolver: (c: any) => Promise<any> }) => {
    capturedResolver.fn = opts.resolver;
    return async () => ({ props: {} });
  },
}));

const { mockResolvePageBlockBySlug } = vi.hoisted(() => ({
  mockResolvePageBlockBySlug: vi.fn<(...a: any[]) => Promise<any>>(),
}));
vi.mock('~/server/services/block-registry.service', () => ({
  BlockRegistry: { resolvePageBlockBySlug: mockResolvePageBlockBySlug },
}));

// The launch's ClickHouse event, which the page sends without awaiting.
vi.mock('~/server/services/blocks/app-listing-open.service', () => ({
  recordAppListingOpen: vi.fn(async () => undefined),
}));
// "Opening clears the hide" read on a signed-in public launch (its own test:
// run-page-reopen-clears-hide.test.ts). Stubbed so this file never reaches the settings cache.
vi.mock('~/server/services/blocks/my-apps-hidden.service', () => ({
  isMyAppHidden: vi.fn(async () => false),
}));

// Real-ish host gate: mature (r/x) requires civitai.red.
vi.mock('~/server/utils/server-domain', async (importOriginal) => ({
  ...(await importOriginal<typeof ServerDomain>()),
  ratingAllowedOnHost: (rating: unknown, host: string) => {
    const mature = typeof rating === 'string' && ['r', 'x'].includes(rating.toLowerCase());
    if (!mature) return true;
    return host === 'civitai.red' || host === 'www.civitai.red';
  },
}));

// The page imports React/Mantine component bits at module top; stub the heavy
// ones so importing the page module in a node unit test doesn't pull a DOM.
vi.mock('@mantine/core', () => ({ Box: () => null, useComputedColorScheme: () => 'dark' }));
vi.mock('~/components/AppBlocks/PageBlockHost', () => ({ PageBlockHost: () => null }));
vi.mock('~/components/AppBlocks/useBlockToken', () => ({ useBlockToken: () => ({}) }));
vi.mock('~/components/Meta/Meta', () => ({ Meta: () => null }));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => null }));

const PAGE = {
  appBlockId: 'ab_1',
  blockId: 'cool-app',
  appId: 'app_1',
  iframeSrc: 'https://cool-app.civit.ai',
  sandbox: 'allow-scripts',
  trustTier: 'unverified' as const,
  name: 'Cool App',
  pageTitle: 'Cool',
  scopes: [],
  contentRating: 'g',
};

function makeCtx(host: string, slug = 'cool-app', user?: Record<string, unknown>) {
  return {
    // `canViewNsfw` is what the mature-capable site grants; the viewer's own level is then read
    // from their settings (`getServerBrowsingLevel`).
    features: { appBlocks: true, appBlocksPages: true, canViewNsfw: true },
    ctx: { params: { slug }, req: { headers: { host } } },
    session: user ? { user } : null,
  };
}

// Browsing levels (NsfwLevel bits: PG=1, PG13=2, R=4, X=8). Pairwise distinct.
const viewerWith = (browsingLevel: number) => ({ id: 51, showNsfw: true, browsingLevel });
const X_VIEWER = viewerWith(15);
const R_VIEWER = viewerWith(7);
const PG_VIEWER = viewerWith(1);

async function loadResolver() {
  if (!capturedResolver.fn) throw new Error('resolver not captured');
  return capturedResolver.fn;
}

describe('run-page SSR — NSFW-app-red-only gate', () => {
  beforeEach(() => {
    // Only clear the registry/host mocks — NOT capturedResolver. The page module
    // is imported once (ESM module cache), so createServerSideProps runs (and
    // captures the resolver) on the first import only; nulling it here would lose
    // it for every subsequent test.
    mockResolvePageBlockBySlug.mockReset();
  });

  it('SFW (g) app renders on civitai.com', async () => {
    mockResolvePageBlockBySlug.mockResolvedValue({ ...PAGE, contentRating: 'g' });
    const resolver = await loadResolver();
    const result = await resolver(makeCtx('civitai.com'));
    expect(result).toHaveProperty('props');
    expect(result.props.appBlockId).toBe('ab_1');
  });

  it('SFW (g) app renders on civitai.red too', async () => {
    mockResolvePageBlockBySlug.mockResolvedValue({ ...PAGE, contentRating: 'g' });
    const resolver = await loadResolver();
    const result = await resolver(makeCtx('civitai.red'));
    expect(result).toHaveProperty('props');
  });

  it('MATURE (x) app 404s on civitai.com', async () => {
    mockResolvePageBlockBySlug.mockResolvedValue({ ...PAGE, contentRating: 'x' });
    const resolver = await loadResolver();
    const result = await resolver(makeCtx('civitai.com'));
    expect(result).toEqual({ notFound: true });
  });

  it('MATURE (x) app renders on civitai.red for a viewer with X enabled', async () => {
    mockResolvePageBlockBySlug.mockResolvedValue({ ...PAGE, contentRating: 'x' });
    const resolver = await loadResolver();
    const result = await resolver(makeCtx('civitai.red', 'cool-app', X_VIEWER));
    expect(result).toHaveProperty('props');
    expect(result.props.appBlockId).toBe('ab_1');
  });

  it('MATURE (r) app 404s on a missing host header (fail-closed)', async () => {
    mockResolvePageBlockBySlug.mockResolvedValue({ ...PAGE, contentRating: 'r' });
    const resolver = await loadResolver();
    const result = await resolver(makeCtx(''));
    expect(result).toEqual({ notFound: true });
  });

  it('still 404s a missing app regardless of host (no regression)', async () => {
    mockResolvePageBlockBySlug.mockResolvedValue(null);
    const resolver = await loadResolver();
    const result = await resolver(makeCtx('civitai.red'));
    expect(result).toEqual({ notFound: true });
  });
});

/**
 * 🔴 On a mature-capable site an R/X app also needs that rating in the viewer's browsing level.
 * An excluded viewer is NOT given a 404: the page renders a hidden state explaining why — and its
 * props carry nothing of the app but the rating (no name, no iframe, no id).
 */
describe("run-page SSR — R/X apps follow the viewer's browsing level", () => {
  beforeEach(() => {
    mockResolvePageBlockBySlug.mockReset();
  });

  it('🔴 a signed-out viewer on civitai.red gets the hidden state for an R app, and nothing else', async () => {
    mockResolvePageBlockBySlug.mockResolvedValue({ ...PAGE, contentRating: 'r' });
    const result = await (await loadResolver())(makeCtx('civitai.red'));
    expect(result).toEqual({
      props: { hiddenByBrowsingLevel: { contentRating: 'r', signedIn: false } },
    });
    const wire = JSON.stringify(result);
    for (const leak of [PAGE.name, PAGE.pageTitle, PAGE.iframeSrc, PAGE.appBlockId, PAGE.appId]) {
      expect(wire).not.toContain(leak);
    }
  });

  it('🔴 a signed-in PG-only viewer gets the hidden state (signed in)', async () => {
    mockResolvePageBlockBySlug.mockResolvedValue({ ...PAGE, contentRating: 'r' });
    const result = await (await loadResolver())(makeCtx('civitai.red', 'cool-app', PG_VIEWER));
    expect(result).toEqual({
      props: { hiddenByBrowsingLevel: { contentRating: 'r', signedIn: true } },
    });
  });

  it('an R-enabled viewer runs the R app', async () => {
    mockResolvePageBlockBySlug.mockResolvedValue({ ...PAGE, contentRating: 'r' });
    const result = await (await loadResolver())(makeCtx('civitai.red', 'cool-app', R_VIEWER));
    expect(result.props.appBlockId).toBe('ab_1');
    expect(result.props.iframeSrc).toBe(PAGE.iframeSrc);
  });

  it('🔴 X needs X: an R-enabled viewer gets the hidden state for an X app', async () => {
    mockResolvePageBlockBySlug.mockResolvedValue({ ...PAGE, contentRating: 'x' });
    const result = await (await loadResolver())(makeCtx('civitai.red', 'cool-app', R_VIEWER));
    expect(result).toEqual({
      props: { hiddenByBrowsingLevel: { contentRating: 'x', signedIn: true } },
    });
  });

  it('a PG-13 app still runs for a PG-only and a signed-out viewer (not gated by the level)', async () => {
    mockResolvePageBlockBySlug.mockResolvedValue({ ...PAGE, contentRating: 'pg13' });
    const resolver = await loadResolver();
    expect((await resolver(makeCtx('civitai.red', 'cool-app', PG_VIEWER))).props.appBlockId).toBe(
      'ab_1'
    );
    expect((await resolver(makeCtx('civitai.red'))).props.appBlockId).toBe('ab_1');
  });

  it('off civitai.red an R app is still a plain 404 (the site gate), whatever the level', async () => {
    mockResolvePageBlockBySlug.mockResolvedValue({ ...PAGE, contentRating: 'r' });
    const result = await (await loadResolver())(makeCtx('civitai.com', 'cool-app', X_VIEWER));
    expect(result).toEqual({ notFound: true });
  });
});

/**
 * 🔴 THE LISTING'S VISIBILITY LEVEL (`pageAppRunVisibleTo`). An approved app whose listing is
 * restricted to moderators, testers or its owner 404s for everyone else, exactly as a missing
 * slug does — and BEFORE the browsing-level notice, which would name the app's rating. Before
 * this gate the page checked only the block's approved status, so all of these rendered.
 *
 * The level is answered through the shared db mock's `$queryRaw` (only the backing-listing
 * read gets a row), so the real gate, reader and role lookup run.
 */
describe("run-page SSR — the listing's visibility level", () => {
  const OWNER = { id: 7301, showNsfw: true, browsingLevel: 15 };
  const STRANGER = { id: 7302, showNsfw: true, browsingLevel: 15 };
  const MODERATOR = { id: 7303, showNsfw: true, browsingLevel: 15, isModerator: true };

  function listingLevel(visibility: string | null) {
    dbMock.dbRead.$queryRaw.mockImplementation((async (query: { text?: string }) =>
      query?.text?.includes('SELECT al."visibility" FROM "app_listings" al')
        ? [{ visibility }]
        : []) as never);
  }

  beforeEach(() => {
    mockResolvePageBlockBySlug.mockReset().mockResolvedValue({ ...PAGE, contentRating: 'g' });
    dbMock.dbRead.$queryRaw.mockReset();
    dbMock.dbRead.appBlock.findUnique.mockReset().mockResolvedValue({
      id: PAGE.appBlockId,
      app: { userId: OWNER.id },
      appListing: null,
    });
  });

  it('🔴 a moderators-only listing 404s for a signed-out viewer and another signed-in user', async () => {
    listingLevel('moderators');
    const resolver = await loadResolver();
    expect(await resolver(makeCtx('civitai.com'))).toEqual({ notFound: true });
    expect(await resolver(makeCtx('civitai.com', 'cool-app', STRANGER))).toEqual({
      notFound: true,
    });
  });

  it('🔴 a private listing 404s for another user but runs for its owner and a moderator', async () => {
    listingLevel('private');
    const resolver = await loadResolver();
    expect(await resolver(makeCtx('civitai.com', 'cool-app', STRANGER))).toEqual({
      notFound: true,
    });
    expect((await resolver(makeCtx('civitai.com', 'cool-app', OWNER))).props.appBlockId).toBe(
      PAGE.appBlockId
    );
    expect((await resolver(makeCtx('civitai.com', 'cool-app', MODERATOR))).props.appBlockId).toBe(
      PAGE.appBlockId
    );
  });

  it('🔴 a refused viewer gets the 404, never the browsing-level notice naming the rating', async () => {
    listingLevel('moderators');
    mockResolvePageBlockBySlug.mockResolvedValue({ ...PAGE, contentRating: 'r' });
    expect(await (await loadResolver())(makeCtx('civitai.red', 'cool-app', PG_VIEWER))).toEqual({
      notFound: true,
    });
  });

  /**
   * 🔴 STORE ACCESS vs THE APP'S AUDIENCE. The request-access redirect is for a viewer with no
   * store access at all; a viewer WITH store access whom this listing's level excludes still gets
   * the bare 404 a missing slug gets (invariant guard: green before the redirect too; the
   * missing-slug side is 'still 404s a missing app' above).
   */
  it('🔴 a viewer WITH store access whom a restricted listing excludes still gets the bare 404', async () => {
    const resolver = await loadResolver();
    for (const level of ['moderators', 'private']) {
      listingLevel(level);
      expect(await resolver(makeCtx('civitai.com', 'cool-app', STRANGER))).toEqual({
        notFound: true,
      });
    }
  });

  /**
   * 🔴 NO EXISTENCE ORACLE for a viewer WITHOUT store access: a public app, a moderators-only app
   * and a slug that does not exist give the same redirect, which differs only in the returnTo
   * echoing the URL asked for — and nothing about the slug is even read.
   */
  describe('a viewer without store access', () => {
    const NO_STORE = { canViewNsfw: true };
    const ctxWithout = (slug: string, user: Record<string, unknown> | null) => ({
      features: NO_STORE,
      ctx: {
        params: { slug },
        resolvedUrl: `/apps/run/${slug}?from=share`,
        req: { headers: { host: 'civitai.com' } },
      },
      session: user ? { user } : null,
    });
    const requestAccess = (slug: string) => ({
      redirect: {
        destination: `/apps/build?request-access=1&returnTo=%2Fapps%2Frun%2F${slug}%3Ffrom%3Dshare`,
        permanent: false,
      },
    });

    it('🔴 public, restricted and missing slugs all redirect identically to Request access', async () => {
      const resolver = await loadResolver();
      listingLevel('public');
      expect(await resolver(ctxWithout('cool-app', STRANGER))).toEqual(requestAccess('cool-app'));
      listingLevel('moderators');
      expect(await resolver(ctxWithout('mods-app', STRANGER))).toEqual(requestAccess('mods-app'));
      mockResolvePageBlockBySlug.mockResolvedValue(null);
      expect(await resolver(ctxWithout('no-such-app', STRANGER))).toEqual(
        requestAccess('no-such-app')
      );
      expect(mockResolvePageBlockBySlug).not.toHaveBeenCalled();
      expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
    });

    it('signed out: sign-in, back to the same URL; banned: the 404 as before', async () => {
      const resolver = await loadResolver();
      expect(await resolver(ctxWithout('cool-app', null))).toEqual({
        redirect: {
          destination:
            '/login?returnUrl=%2Fapps%2Frun%2Fcool-app%3Ffrom%3Dshare&reason=perform-action',
          permanent: false,
        },
      });
      expect(
        await resolver(
          ctxWithout('cool-app', { ...STRANGER, bannedAt: new Date('2026-09-01T00:00:00Z') })
        )
      ).toEqual({ notFound: true });
    });
  });

  it('a public or unset level, or no listing row, runs for a signed-out viewer as before', async () => {
    const resolver = await loadResolver();
    for (const visibility of ['public', null]) {
      listingLevel(visibility);
      expect((await resolver(makeCtx('civitai.com'))).props.appBlockId).toBe(PAGE.appBlockId);
    }
    dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
    expect((await resolver(makeCtx('civitai.com'))).props.appBlockId).toBe(PAGE.appBlockId);
  });
});
