/**
 * `/apps/build` in `request` mode (a signed-in viewer the build gate refuses) — the pitch is
 * CENTRED in the body column and capped at the pitch measure, measured on real geometry.
 *
 * The defect: on a wide screen, a viewer with no store flag (so no rail beside the content)
 * saw the "Build" title and the 960px pitch flush against the left edge of the column, with
 * the rest of the row empty. The page now passes the layout's own `measure` + `align="center"`,
 * so the title and the pitch centre together.
 *
 * Unlike `build-page-views.browser.test.tsx`, the layout is NOT stubbed here: the real
 * `AppsPageLayout` and the real pitch render, with Mantine's stylesheet loaded, because the
 * claim is about pixels. Only the Request access panel (its own tRPC queries) is a stand-in.
 */
import '@mantine/core/styles.css';
import type { ReactNode } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';
import type * as TrpcMod from '~/utils/trpc';

// A signed-in member with NO store flag: no rail, so nothing for the content to line up with.
vi.mock('~/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ id: 12, username: 'member', isModerator: false }),
}));
vi.mock('~/providers/FeatureFlagsProvider', () => ({ useFeatureFlags: () => ({}) }));
vi.mock('~/providers/IsClientProvider', () => ({ useIsClient: () => true }));
vi.mock('~/components/Meta/Meta', () => ({ Meta: () => null }));
// Server-only: the page module's `getServerSideProps` is not under test here.
vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: () => async () => ({ props: {} }),
}));
vi.mock('~/components/AppLayout/AppLayout', () => ({
  AppLayout: ({ children }: { children: ReactNode }) => children,
  useCollapseSubnavWhenHidden: () => undefined,
}));
vi.mock('~/components/Apps/AppAssistant/AppAssistantWorkspace', () => ({
  AppAssistantWorkspace: () => null,
}));
vi.mock('~/components/Apps/AppAccessRequest/AppAccessRequestPanel', () => ({
  AppAccessRequestPanel: () => <div style={{ height: 160 }}>Request access</div>,
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcMod>()),
  trpc: makeTrpcProxy({ 'blocks.getNavSummary': { useQuery: () => ({ data: undefined }) } }),
}));

const { default: AppsBuildPage } = await import('~/pages/apps/build');

/** The pitch's cap, as a literal: the contract, not a value read back from the code. */
const PITCH_MAX = 960;

/**
 * Two points, so "centred" is not a claim about one width: the operator's ~2256px screen
 * (no rail, ~1290px of surplus) and a common 1440 desktop (~450px of surplus).
 */
const VIEWPORTS = [
  { width: 2256, height: 1200 },
  { width: 1440, height: 900 },
] as const;

async function renderAndMeasure(width: number, height: number) {
  await page.viewport(width, height);
  renderWithProviders(<AppsBuildPage mode="request" />);
  await expect.element(page.getByTestId('apps-build-pitch')).toBeInTheDocument();
  await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));

  const container = document.querySelector('.mantine-Container-root') as HTMLElement;
  const column = document.querySelector('[data-apps-chrome="body-column"]') as HTMLElement;
  const pitch = document.querySelector('[data-testid="apps-build-pitch"]') as HTMLElement;
  const title = page.getByRole('heading', { level: 2, name: 'Build' }).element() as HTMLElement;
  const c = column.getBoundingClientRect();
  const p = pitch.getBoundingClientRect();
  const t = title.getBoundingClientRect();
  return {
    // Guard-the-guard: without Mantine's stylesheet the Container has no padding and nothing
    // here is laid out the way production lays it out.
    styleSheetLoaded: parseFloat(getComputedStyle(container).paddingLeft) > 0,
    hasRail: document.querySelector('[data-apps-chrome="rail"]') !== null,
    columnWidth: c.width,
    leftGap: p.left - c.left,
    rightGap: c.right - p.right,
    pitchWidth: p.width,
    pitchLeft: p.left,
    titleLeft: t.left,
  };
}

describe.each(VIEWPORTS)('/apps/build request mode @$width', ({ width, height }) => {
  test('🔴 the pitch is centred in the body column and capped at the pitch measure', async () => {
    const g = await renderAndMeasure(width, height);
    await cleanup();
    expect(g.styleSheetLoaded, 'Mantine stylesheet did not load').toBe(true);
    // The case the operator reported: no rail beside the content.
    expect(g.hasRail).toBe(false);
    // Positive control: the column really has room to spare, so "centred" is a real claim
    // (a column no wider than the pitch would put both gaps at 0 whatever the alignment).
    expect(g.columnWidth).toBeGreaterThan(PITCH_MAX + 200);
    // Capped, and not collapsed to its content either.
    expect(g.pitchWidth).toBeLessThanOrEqual(PITCH_MAX);
    expect(g.pitchWidth).toBeGreaterThan(PITCH_MAX - 2);
    expect(
      Math.abs(g.leftGap - g.rightGap),
      `left gap ${g.leftGap}px vs right gap ${g.rightGap}px`
    ).toBeLessThanOrEqual(2);
  });

  test('the title starts at the pitch’s left edge (they centre together)', async () => {
    const g = await renderAndMeasure(width, height);
    await cleanup();
    expect(g.styleSheetLoaded).toBe(true);
    expect(Math.abs(g.titleLeft - g.pitchLeft)).toBeLessThanOrEqual(1);
    // …and that edge is not the column's own left edge (which is where it sat before).
    expect(g.leftGap).toBeGreaterThan(100);
  });
});
