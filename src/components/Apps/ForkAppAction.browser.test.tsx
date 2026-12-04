import Router from 'next/router';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import type * as FeatureFlagsMod from '~/providers/FeatureFlagsProvider';
import type * as TrpcMod from '~/utils/trpc';
import type * as NotificationsMod from '~/utils/notifications';
import type { ListingDetail } from '~/server/schema/blocks/app-listing-read.schema';

/**
 * FORKABLE APPS, PR 3 — the Fork action, mounted where users meet it: the store page
 * (`AppListingDetailBody`'s "Use this app" card) and the running app's ⋮ menu (`AppBlockChrome`).
 *
 * Claims: Fork shows ONLY with App Assistant + the `app-blocks-fork` flag + a forkable, publicly
 * visible, on-site listing + a signed-in viewer; it is hidden on the dev tunnel and the review
 * preview; a click calls `appListings.startFork` with the listing id and nothing else, then opens
 * App Assistant on the new fork.
 *
 * The listing read is synchronous in this file, so an absence asserted right after the menu
 * opens is measured against a listing that has already rendered (not the empty first frame).
 */

const FORK_SLUG = 'pixel-garden-fork-7a8b';
const LISTING_ID = 'apl_ui_fork_9001';

const m = vi.hoisted(() => ({
  features: {} as Record<string, boolean>,
  user: null as unknown,
  detail: null as unknown,
  starts: [] as unknown[],
  workTarget: null as unknown,
  workTargetInputs: [] as unknown[],
}));

vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => m.user }));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsMod>()),
  useFeatureFlags: () => m.features,
  useOptionalFeatureFlags: () => m.features,
}));
vi.mock('~/utils/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationsMod>()),
  showErrorNotification: vi.fn(),
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../test/trpcProxyStub');
  return {
    ...(await importOriginal<typeof TrpcMod>()),
    trpc: makeTrpcProxy({
      'appListings.startFork': {
        useMutation: (opts?: { onSuccess?: (data: unknown, vars: unknown) => unknown }) => ({
          mutate: (input: unknown) => {
            m.starts.push(input);
            void opts?.onSuccess?.(
              {
                forkSlug: FORK_SLUG,
                parentName: 'Pixel Garden',
                parentListingId: LISTING_ID,
                seed: { url: 'https://seeds.ui.test/x.zip', sha256: 'e'.repeat(64), bytes: 10 },
              },
              input
            );
          },
          isPending: false,
        }),
      },
      'appListings.getWorkTarget': {
        useQuery: (input: unknown, opts?: { enabled?: boolean }) => {
          if (!opts?.enabled) return { data: undefined };
          m.workTargetInputs.push(input);
          return { data: m.workTarget };
        },
      },
      'appListings.getAppDetail': {
        useQuery: () => ({ data: m.detail, isLoading: false, error: null }),
      },
    }),
  };
});
vi.mock('~/components/Apps/AppListingReviews', () => ({
  AppListingReviews: () => <div data-testid="mock-reviews" />,
}));
vi.mock('~/components/Apps/AppListingComments', () => ({
  AppListingComments: () => <div data-testid="mock-comments" />,
}));

const { AppListingDetailBody } = await import('./AppListingDetailBody');
const { AppBlockChrome } = await import('~/components/AppBlocks/IframeHost');

const ACCESS = { appBlocks: true, appListings: true, appAssistant: true, appBlocksFork: true };
const SIGNED_IN = { id: 9101, username: 'forker', isModerator: false };

function detail(over: Partial<ListingDetail> = {}): ListingDetail {
  return {
    id: LISTING_ID,
    serialId: 9002,
    slug: 'pixel-garden',
    kind: 'onsite',
    collaborators: [],
    name: 'Pixel Garden',
    tagline: 'Grow pixels',
    description: null,
    category: 'utility',
    contentRating: null,
    isBeta: false,
    betaMessage: null,
    forkable: true,
    forkOf: null,
    restrictedAudience: null,
    iconUrl: null,
    coverUrl: null,
    creator: null,
    recommend: { recommendedCount: 0, notRecommendedCount: 0, recommendPct: null },
    reviewCount: 0,
    installCount: 3,
    sourceRepoUrl: null,
    updatedAt: '2026-10-01T00:00:00.000Z',
    screenshots: [],
    scopes: [],
    connectScopes: [],
    kindData: {
      kind: 'onsite',
      appBlockId: 'ab_ui_fork_9003',
      hasPage: true,
      liveUrl: 'https://pixel-garden.civit.ai',
    },
    ...over,
  } as ListingDetail;
}

beforeEach(async () => {
  await page.viewport(1440, 900);
  m.features = { ...ACCESS };
  m.user = SIGNED_IN;
  m.detail = detail();
  m.starts = [];
  m.workTarget = null;
  m.workTargetInputs = [];
  vi.mocked(Router.push).mockClear();
});

async function renderStorePage(d: ListingDetail) {
  const { container } = await renderWithProviders(<AppListingDetailBody detail={d} />);
  await expect.element(page.getByTestId('apps-listing-action-card')).toBeInTheDocument();
  return container;
}

describe('the store page — Fork in the "Use this app" card', () => {
  test('shown to a viewer with access, on a forkable public listing; a click forks and opens App Assistant', async () => {
    await renderStorePage(detail());
    const fork = page.getByTestId('apps-listing-fork');
    await expect.element(fork).toBeInTheDocument();
    expect(fork.element().textContent).toBe('Fork');
    await userEvent.click(fork);
    expect(m.starts).toEqual([{ listingId: LISTING_ID }]);
    expect(vi.mocked(Router.push)).toHaveBeenCalledWith(`/apps/build?fork=${FORK_SLUG}`);
  });

  const noFork = (): void => {
    m.features = { ...ACCESS, appBlocksFork: false };
  };
  const noAssistant = (): void => {
    m.features = { ...ACCESS, appAssistant: false };
  };
  const signedOut = (): void => {
    m.user = null;
  };
  const nothing = (): void => undefined;
  test.each([
    ['the fork flag is off', noFork, {}],
    ['the viewer has no App Assistant', noAssistant, {}],
    ['the viewer is signed out', signedOut, {}],
    ['the author has not opted in', nothing, { forkable: false }],
    ['the listing is restricted to a cohort', nothing, { restrictedAudience: 'testers' }],
  ] as const)('hidden when %s', async (_why, arrange, over) => {
    arrange();
    await renderStorePage(detail(over as Partial<ListingDetail>));
    expect(page.getByTestId('apps-listing-fork').elements()).toHaveLength(0);
  });
});

async function openOverflow() {
  await page.getByTestId('app-block-menu-trigger').click();
  await expect.element(page.getByTestId('app-block-menu-dropdown')).toBeInTheDocument();
  await expect.element(page.getByText('Manage apps')).toBeInTheDocument();
}

function renderChrome(hostSurface: string) {
  return renderWithProviders(
    <AppBlockChrome
      blockInstanceId="inst-fork"
      appName="Pixel Garden"
      slug="pixel-garden"
      slotId="app.page"
      hostSurface={hostSurface as never}
    />
  );
}

describe('the running app’s ⋮ menu — Fork', () => {
  test('offered on the run page; a click forks and opens App Assistant', async () => {
    await renderChrome('page-run');
    await openOverflow();
    const item = page.getByTestId('app-block-fork-menu-item');
    await expect.element(item).toBeInTheDocument();
    expect(item.element().textContent).toBe('Fork');
    await userEvent.click(item);
    expect(m.starts).toEqual([{ listingId: LISTING_ID }]);
    expect(vi.mocked(Router.push)).toHaveBeenCalledWith(`/apps/build?fork=${FORK_SLUG}`);
  });

  test.each(['dev-tunnel', 'review-preview'])('hidden on the %s surface', async (surface) => {
    await renderChrome(surface);
    await openOverflow();
    expect(page.getByTestId('app-block-fork-menu-item').elements()).toHaveLength(0);
  });

  test('hidden when the listing is not forkable (positive control: same surface as the offered case)', async () => {
    m.detail = detail({ forkable: false });
    await renderChrome('page-run');
    await openOverflow();
    expect(page.getByTestId('app-block-fork-menu-item').elements()).toHaveLength(0);
  });

  test('hidden with the fork flag off', async () => {
    m.features = { ...ACCESS, appBlocksFork: false };
    await renderChrome('page-run');
    await openOverflow();
    expect(page.getByTestId('app-block-fork-menu-item').elements()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// "Work on this app" — the app's TEAM gets it in place of Fork (the server's `getWorkTarget`
// answers them and nobody else), with App Assistant and the `app-blocks-work-on-app` flag.
// ---------------------------------------------------------------------------

const WORK_ACCESS = { ...ACCESS, appBlocksWorkOnApp: true };
const TEAM_TARGET = {
  listingId: LISTING_ID,
  slug: 'pixel-garden',
  appName: 'Pixel Garden',
  publishRequestId: 'pubreq_ui_work_9004',
  version: '1.4.0',
  state: 'live',
  notice: null,
};

describe('the store page — "Work on this app" for the team, Fork for everyone else', () => {
  test('a team member gets "Work on this app" and no Fork', async () => {
    m.features = WORK_ACCESS;
    m.workTarget = TEAM_TARGET;
    await renderStorePage(detail());
    const work = page.getByTestId('apps-listing-work-on-app-button');
    await expect.element(work).toBeInTheDocument();
    expect(work.element().textContent).toBe('Work on this app');
    expect(work.element().getAttribute('href')).toBe('/apps/build?work=pixel-garden');
    expect(page.getByTestId('apps-listing-fork').elements()).toHaveLength(0);
    expect(m.workTargetInputs).toContainEqual({ listingId: LISTING_ID });
  });

  test('a viewer the server gives no target keeps Fork', async () => {
    m.features = WORK_ACCESS;
    await renderStorePage(detail());
    await expect.element(page.getByTestId('apps-listing-fork')).toBeInTheDocument();
    expect(page.getByTestId('apps-listing-work-on-app-button').elements()).toHaveLength(0);
  });

  test('with the flag off nothing is asked, and Fork stays', async () => {
    m.workTarget = TEAM_TARGET;
    await renderStorePage(detail());
    await expect.element(page.getByTestId('apps-listing-fork')).toBeInTheDocument();
    expect(page.getByTestId('apps-listing-work-on-app-button').elements()).toHaveLength(0);
    expect(m.workTargetInputs).toEqual([]);
  });
});

describe('the listing ⋮ menu — "Work on this app"', () => {
  async function openListingMenu() {
    await renderStorePage(detail());
    await page.getByTestId('apps-listing-actions-menu').click();
  }

  test('offered to a team member, read only once the menu opens', async () => {
    m.features = { ...WORK_ACCESS, appBlocksFork: false };
    m.workTarget = TEAM_TARGET;
    await openListingMenu();
    const item = page.getByTestId('apps-listing-work-on-app');
    await expect.element(item).toBeInTheDocument();
    expect(item.element().getAttribute('href')).toBe('/apps/build?work=pixel-garden');
  });

  test('not offered to a viewer the server gives no target', async () => {
    m.features = { ...WORK_ACCESS, appBlocksFork: false };
    await renderStorePage(detail());
    const before = m.workTargetInputs.length;
    await page.getByTestId('apps-listing-actions-menu').click();
    // The open menu asked for itself, and still shows nothing.
    await expect.poll(() => m.workTargetInputs.length).toBeGreaterThan(before);
    expect(page.getByTestId('apps-listing-work-on-app').elements()).toHaveLength(0);
  });
});

describe('the running app’s ⋮ menu — "Work on this app" and its surface table', () => {
  test.each(['page-run', 'model-slot', 'private-run'])(
    'offered to the team on %s, where Fork then steps aside',
    async (surface) => {
      m.features = WORK_ACCESS;
      m.workTarget = TEAM_TARGET;
      await renderChrome(surface);
      await openOverflow();
      const item = page.getByTestId('app-block-work-menu-item');
      await expect.element(item).toBeInTheDocument();
      expect(item.element().textContent).toBe('Work on this app');
      expect(page.getByTestId('app-block-fork-menu-item').elements()).toHaveLength(0);
    }
  );

  test.each(['dev-tunnel', 'review-preview'])(
    'hidden on %s, and nothing asked',
    async (surface) => {
      m.features = WORK_ACCESS;
      m.workTarget = TEAM_TARGET;
      await renderChrome(surface);
      await openOverflow();
      expect(page.getByTestId('app-block-work-menu-item').elements()).toHaveLength(0);
      expect(m.workTargetInputs).toEqual([]);
    }
  );

  test('a viewer the server gives no target sees Fork, not "Work on this app"', async () => {
    m.features = WORK_ACCESS;
    await renderChrome('page-run');
    await openOverflow();
    await expect.element(page.getByTestId('app-block-fork-menu-item')).toBeInTheDocument();
    expect(page.getByTestId('app-block-work-menu-item').elements()).toHaveLength(0);
  });
});
test('offered on a private run of a delisted app, which the store read cannot see', async () => {
  m.features = WORK_ACCESS;
  m.workTarget = TEAM_TARGET;
  m.detail = null;
  await renderChrome('private-run');
  await openOverflow();
  await expect.element(page.getByTestId('app-block-work-menu-item')).toBeInTheDocument();
  expect(m.workTargetInputs).toContainEqual({ slug: 'pixel-garden' });
});

test('every host that offers Fork also offers "Work on this app", so the team never loses both', async () => {
  const { FORK_HOST_SURFACES } = await import('~/components/Apps/ForkAppAction');
  const { WORK_HOST_SURFACES } = await import('~/components/Apps/WorkOnAppAction');
  for (const [surface, fork] of Object.entries(FORK_HOST_SURFACES)) {
    if (fork)
      expect(WORK_HOST_SURFACES[surface as keyof typeof WORK_HOST_SURFACES], surface).toBe(true);
  }
});
