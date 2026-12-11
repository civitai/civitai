import { MantineProvider } from '@mantine/core';
import '@mantine/core/styles.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import type * as FeatureFlagsMod from '~/providers/FeatureFlagsProvider';
import type * as NotificationsMod from '~/utils/notifications';
import type * as TrpcMod from '~/utils/trpc';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

/**
 * "Report this app" in the running app's chrome, mounted through the real `AppBlockChrome` so the
 * seam is under test: the chrome derives the target from its props, places the button beside
 * Feedback, and passes its host surface and app route. The report mutation is real React Query
 * over a recording `mutationFn`, so its input is what the browser would send.
 *
 * Every "absent" case differs from the present control (the first test) in one input, and the
 * item asks the server nothing on mount, so its absence is decided at first render.
 */

const mocks = vi.hoisted(() => ({
  features: {} as Record<string, boolean>,
  user: null as unknown,
  reportInputs: [] as unknown[],
}));

vi.mock('~/utils/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationsMod>()),
  showSuccessNotification: () => undefined,
}));

vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => mocks.user }));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsMod>()),
  useFeatureFlags: () => mocks.features,
  useOptionalFeatureFlags: () => mocks.features,
}));

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { useMutation, useQuery } = await import('@tanstack/react-query');
  return {
    ...(await importOriginal<typeof TrpcMod>()),
    trpc: makeTrpcProxy(
      {
        // Feedback stays hidden here: it is not what this suite is about.
        'appFeedback.getEligibility': {
          useQuery: (input: unknown, opts?: Record<string, unknown>) =>
            useQuery({
              queryKey: [['appFeedback', 'getEligibility'], { input, type: 'query' }],
              queryFn: async () => ({ eligible: false }),
              ...opts,
            }),
        },
        'appListings.reportListing': {
          useMutation: (opts?: Record<string, unknown>) =>
            useMutation({
              ...opts,
              mutationFn: async (input: unknown) => {
                mocks.reportInputs.push(input);
                return { reportId: 'alrp_browser_1' };
              },
            }),
        },
        'appListings.getAppDetail': {
          useQuery: (input: unknown, opts?: Record<string, unknown>) =>
            useQuery({
              queryKey: [['appListings', 'getAppDetail'], { input, type: 'query' }],
              queryFn: async () => null,
              ...opts,
            }),
        },
        'appListings.getMyReview': {
          useQuery: (input: unknown, opts?: Record<string, unknown>) =>
            useQuery({
              queryKey: [['appListings', 'getMyReview'], { input, type: 'query' }],
              queryFn: async () => null,
              ...opts,
            }),
        },
      },
      {
        useUtils: () => ({
          blocks: { listMyScopeGrants: { invalidate: vi.fn(async () => undefined) } },
        }),
      }
    ),
  };
});

// eslint-disable-next-line import/first
import { AppBlockChrome } from '~/components/AppBlocks/IframeHost';

const SLUG = 'pixel-forge';
const APP_BLOCK_ID = 'ab_report_77';

const PAGE_PROPS = {
  appBlockId: APP_BLOCK_ID,
  slug: SLUG,
  slotId: 'app.page',
  hostSurface: 'page-run',
  appRoute: '/gallery/42?token=sk_test_secret#top',
} as const;

function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = React.useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { refetchOnWindowFocus: false, retry: false, staleTime: Infinity },
          mutations: { retry: false },
        },
      })
  );
  return (
    <QueryClientProvider client={queryClient}>
      <MantineProvider>{children}</MantineProvider>
    </QueryClientProvider>
  );
}

async function renderChrome(props: Record<string, unknown> = PAGE_PROPS) {
  render(<AppBlockChrome blockInstanceId="inst-report" appName="Pixel Forge" {...props} />, {
    wrapper: Providers,
  });
  // The bar itself has rendered, so an absent button is absent, not not-yet-rendered.
  await expect.element(page.getByTestId('app-block-chrome')).toBeInTheDocument();
}

const reportButton = () => page.getByTestId('app-block-report-button');

beforeEach(async () => {
  mocks.features = { appListings: true, appBlocksChromeReport: true };
  mocks.user = { id: 7, username: 'viewer', isModerator: false };
  mocks.reportInputs = [];
  await page.viewport(1280, 900);
});

describe('"Report this app" in the app chrome', () => {
  // The positive control for every absent case below: same viewer, flags and host.
  test('a signed-in viewer on the page run sees it, and the report carries the route without its query', async () => {
    await renderChrome();
    await expect.element(reportButton()).toBeVisible();
    expect(reportButton().element().getAttribute('aria-label')).toBe('Report this app');

    await reportButton().click();
    await page.getByRole('radio', { name: 'Broken — does not work' }).click();
    await page.getByRole('button', { name: 'Submit report' }).click();

    await vi.waitFor(() => expect(mocks.reportInputs).toHaveLength(1));
    expect(mocks.reportInputs[0]).toEqual({
      target: { slug: SLUG },
      appRoute: '/gallery/42',
      reason: 'broken',
      details: undefined,
    });
    // Spent once the report lands: a second one would be the server's one-open-report CONFLICT.
    await expect.element(reportButton()).toBeDisabled();
  });

  test('the model slot offers it too, by AppBlock id and with no route', async () => {
    await renderChrome({
      appBlockId: APP_BLOCK_ID,
      slotId: 'model.sidebar_top',
      modelId: 4242,
      hostSurface: 'model-slot',
    });
    await expect.element(reportButton()).toBeVisible();
    await reportButton().click();
    await page.getByRole('radio', { name: 'Spam' }).click();
    await page.getByRole('button', { name: 'Submit report' }).click();
    await vi.waitFor(() => expect(mocks.reportInputs).toHaveLength(1));
    expect(mocks.reportInputs[0]).toEqual({
      target: { appBlockId: APP_BLOCK_ID },
      reason: 'spam',
      details: undefined,
    });
  });

  test('absent for a signed-out viewer', async () => {
    mocks.user = null;
    await renderChrome();
    expect(reportButton().elements()).toHaveLength(0);
  });

  test.each(['dev-tunnel', 'review-preview', 'private-run'] as const)(
    'absent on the %s host',
    async (hostSurface) => {
      await renderChrome({ ...PAGE_PROPS, hostSurface });
      expect(reportButton().elements()).toHaveLength(0);
    }
  );

  test('absent while the chrome-report flag is off', async () => {
    mocks.features = { appListings: true };
    await renderChrome();
    expect(reportButton().elements()).toHaveLength(0);
  });
});
