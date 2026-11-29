import '@mantine/core/styles.css';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';
import type * as TrpcMod from '~/utils/trpc';
import type { MyAppRow } from '~/server/services/blocks/my-apps.logic';

/**
 * `/apps` — the "My apps" PAGE, mounted for real: the shared `AppsPageLayout` around
 * `AppsHomeBody`.
 *
 * What a viewer would notice: the page title twice. The title is the layout's `title` (the
 * shared apps chrome may render it as a heading or as a sections-menu trigger), so the body must
 * not add its own. This counts every "My apps" TITLE on the page, whatever element renders it,
 * and leaves out navigation links (the rail lists a "My apps" section link).
 *
 * The page module calls `createServerSideProps` at import time, which pulls the server graph into
 * a browser bundle — stubbed, as `AppActivityPage.browser.test.tsx` does. `Meta` needs a browser
 * router provider `renderWithProviders` does not mount, so it is stubbed too.
 */

const APP: MyAppRow = {
  listingId: 'apl_page1',
  slug: 'pixel-forge',
  name: 'Pixel Forge',
  category: null,
  iconUrl: null,
  coverUrl: null,
  kind: 'page',
  launchHref: '/apps/run/pixel-forge',
  external: false,
  lastUsedAt: new Date('2026-10-20T00:00:00.000Z'),
};

vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ id: 41, username: 'v' }) }));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcMod>()),
  trpc: makeTrpcProxy(
    {
      'appListings.listMyApps': {
        useQuery: () => ({
          data: { apps: [APP], hidden: {}, removedCount: 0, removedSlugsByListingId: {} },
          isLoading: false,
          isError: false,
          refetch: vi.fn(),
        }),
      },
    },
    { useUtils: () => ({ appListings: { listMyApps: { invalidate: vi.fn() } } }) }
  ),
}));
vi.mock('~/providers/FeatureFlagsProvider', () => ({
  useFeatureFlags: () => ({ appListings: true, appBlocks: true, appBlocksPages: true }),
  useOptionalFeatureFlags: () => ({ appListings: true, appBlocks: true, appBlocksPages: true }),
}));
vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: () => async () => ({ props: {} }),
}));
vi.mock('~/components/Meta/Meta', () => ({ Meta: () => null }));

const AppsHomePage = (await import('~/pages/apps/index')).default;

/** Elements whose own text is exactly "My apps", outside links and navigation. */
function myAppsTitles() {
  return Array.from(document.body.querySelectorAll<HTMLElement>('*')).filter(
    (el) =>
      (el.textContent ?? '').trim() === 'My apps' &&
      // The innermost element carrying the text, so a wrapper is not counted twice.
      !Array.from(el.children).some((c) => (c.textContent ?? '').trim() === 'My apps') &&
      !el.closest('a, nav, [role="navigation"], [role="menu"]')
  );
}

describe('/apps page title', () => {
  test('🔴 the page shows exactly ONE "My apps" title (the layout\'s), not one per component', async () => {
    renderWithProviders(<AppsHomePage />);
    // Positive control: the body rendered, so a duplicate heading would be on the page by now.
    await expect
      .element(page.getByRole('link', { name: 'Pixel Forge', exact: true }))
      .toBeVisible();
    await expect.poll(() => myAppsTitles().length).toBeGreaterThan(0);
    expect(myAppsTitles()).toHaveLength(1);
    expect(
      page.getByRole('heading', { name: 'My apps', exact: true }).elements().length
    ).toBeLessThanOrEqual(1);
  });
});
