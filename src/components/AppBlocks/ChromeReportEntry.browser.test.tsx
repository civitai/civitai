import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative imports.
import { renderWithProviders } from '../../../test/component-setup';
import { installTrpcWire, renderWithTrpcWire } from '../../../test/trpcWireHarness';
import { ChromeReportEntry } from '~/components/AppBlocks/ChromeReportEntry';
import { AppBlockChrome } from '~/components/AppBlocks/IframeHost';

/**
 * "Report this app" in the running app's chrome, mounted through the real `AppBlockChrome` under
 * the app's real tRPC client and providers (`renderWithTrpcWire`: only the network is faked), so
 * the seam is under test: the chrome derives the target from its props, places the button beside
 * Feedback, and passes its host surface and app route; what is asserted is what the click sends.
 *
 * Every "absent" case differs from the present control (the first test) in one input, and the
 * item asks the server nothing on mount, so its absence is decided at first render.
 */

const VIEWER = { id: 7031, username: 'frame_reporter' };
const SLUG = 'pixel-forge';
const APP_BLOCK_ID = 'ab_report_77';
const FLAGS_ON = { appListings: true, appBlocksChromeReport: true };

const PAGE_PROPS = {
  appBlockId: APP_BLOCK_ID,
  slug: SLUG,
  slotId: 'app.page',
  hostSurface: 'page-run',
  appRoute: '/gallery/42?token=sk_test_secret#top',
} as const;

let wire: ReturnType<typeof installTrpcWire> | undefined;
let mounted: { unmount: () => void } | undefined;
afterEach(() => {
  mounted?.unmount();
  wire?.restore();
  mounted = wire = undefined;
});

async function renderChrome(
  props: Record<string, unknown> = PAGE_PROPS,
  flags: Record<string, boolean> = FLAGS_ON
) {
  wire = installTrpcWire({
    // Feedback stays hidden here: it is not what this suite is about.
    'appFeedback.getEligibility': () => ({ eligible: false }),
    'appListings.reportListing': () => ({ reportId: 'alrp_browser_1' }),
  });
  mounted = await renderWithTrpcWire(
    <AppBlockChrome blockInstanceId="inst-report" appName="Pixel Forge" {...props} />,
    { viewer: VIEWER, flags }
  );
  // The bar itself has rendered, so an absent button is absent, not not-yet-rendered.
  await expect.element(page.getByTestId('app-block-chrome')).toBeInTheDocument();
}

const reportButton = () => page.getByTestId('app-block-report-button');
const reportCalls = () => wire?.callsTo('appListings.reportListing') ?? [];

async function submitReport(reasonLabel: string) {
  await reportButton().click();
  await page.getByRole('radio', { name: reasonLabel }).click();
  await page.getByRole('button', { name: 'Submit report' }).click();
}

describe('"Report this app" in the app chrome', () => {
  // The positive control for every absent case below: same viewer, flags and host.
  test('a signed-in viewer on the page run sees it, and the report carries the route without its query', async () => {
    await renderChrome();
    await expect.element(reportButton()).toBeVisible();
    expect(reportButton().element().getAttribute('aria-label')).toBe('Report this app');
    expect(reportCalls()).toEqual([]);

    await submitReport('Broken — does not work');

    await expect.poll(() => reportCalls().length).toBe(1);
    expect(reportCalls()[0].input).toEqual({
      target: { slug: SLUG },
      appRoute: '/gallery/42',
      reason: 'broken',
      // Added by the app's own tRPC client link, as on every signed-in request.
      authed: true,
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
    await submitReport('Spam');
    await expect.poll(() => reportCalls().length).toBe(1);
    expect(reportCalls()[0].input).toEqual({
      target: { appBlockId: APP_BLOCK_ID },
      reason: 'spam',
      authed: true,
    });
  });

  test.each(['dev-tunnel', 'review-preview', 'private-run'] as const)(
    'absent on the %s host',
    async (hostSurface) => {
      await renderChrome({ ...PAGE_PROPS, hostSurface });
      expect(reportButton().elements()).toHaveLength(0);
    }
  );

  test('absent while the chrome-report flag is off', async () => {
    await renderChrome(PAGE_PROPS, { appListings: true });
    expect(reportButton().elements()).toHaveLength(0);
  });

  // The wire harness always has a viewer, so the signed-out case mounts the entry itself under
  // the scaffold's signed-out session; the signed-in mount beside it is its control.
  test('absent for a signed-out viewer', async () => {
    const props = { target: { slug: SLUG }, hostSurface: 'page-run' as const, appRoute: '/' };
    const signedIn = renderWithProviders(<ChromeReportEntry {...props} />, {
      user: { id: VIEWER.id, username: VIEWER.username },
      flags: FLAGS_ON,
    });
    await expect.element(reportButton()).toBeVisible();
    (await signedIn).unmount();

    // A sibling in the same tree: once it is in the DOM, the entry's own render has committed too,
    // so the count below is the entry's answer, not a tree that has not rendered yet.
    renderWithProviders(
      <>
        <ChromeReportEntry {...props} />
        <span data-testid="signed-out-tree-rendered" />
      </>,
      { flags: FLAGS_ON }
    );
    await expect.element(page.getByTestId('signed-out-tree-rendered')).toBeInTheDocument();
    expect(reportButton().elements()).toHaveLength(0);
  });
});
