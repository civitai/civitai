import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup } from 'vitest-browser-react';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import {
  box,
  cascadeEvidence,
  NARROW_PHONE_VIEWPORT,
  nextLayout,
  renderAtViewport,
} from '../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { AppAnalyticsPanel } from './AppAnalyticsPanel';
import { RevenuePanel } from './RevenuePanel';

/**
 * The Apps Dashboard's Revenue and Analytics tabs at PHONE width, against the REAL cascade.
 *
 * The layout claims are "no horizontal scroll on a phone" and "the per-app card's
 * figures wrap under the name instead of squeezing it". Neither is visible in the `component`
 * tier, which loads no Mantine or Tailwind CSS (every `Group` is `display: block` there), so
 * this file asserts the cascade loaded before it measures anything.
 *
 * Measured at TWO widths — 360 (the narrow end of the phone band) and 1280 (desktop) — so the
 * wrap is shown to be a width decision rather than something that always (or never) happens.
 * The fixture is deliberately hostile: a long app name and seven-digit Buzz figures.
 */

const mocks = {
  revenue: undefined as unknown,
  apps: [] as unknown[],
  analytics: undefined as unknown,
};

/**
 * The real `~/utils/trpc` hooks over a scripted network (no own-module mock — see
 * `no-own-module-mock-growth.test.ts`). Each procedure answers from `mocks`.
 */
function withNetwork(ui: React.ReactElement) {
  const answer = (path: string) => {
    if (path === 'blocks.getMyRevenue') return mocks.revenue;
    if (path === 'blocks.getMyApps') return mocks.apps;
    if (path === 'blocks.getMyAppAnalytics') return mocks.analytics;
    return undefined;
  };
  return <ScriptedTrpcNetwork answer={answer}>{ui}</ScriptedTrpcNetwork>;
}

// Chart.js needs a real canvas; a fixed-height stand-in keeps the box realistic.
vi.mock('react-chartjs-2', () => ({
  Line: () => <div data-testid="chart" style={{ height: 160, width: '100%' }} />,
}));

const LONG_NAME = 'An Extraordinarily Long Application Name For The Revenue Card';
const bucket = (count: number, feeBuzz: number) => ({
  count,
  feeBuzz,
  byBuzzType: { yellow: feeBuzz - 7, blue: 7 },
});
const REVENUE = {
  authorFees: {
    paidWindowDays: 90,
    accrued: bucket(31, 1_234_567),
    settled: bucket(52, 7_654_321),
    byApp: [
      { appBlockId: 'apb_long', accrued: bucket(30, 1_234_000), settled: bucket(50, 7_654_000) },
      { appBlockId: 'apb_two', accrued: bucket(1, 567), settled: bucket(2, 321) },
    ],
    daily: [
      {
        day: '2026-11-11',
        count: 9,
        feeBuzz: 1_234_567,
        pendingBuzz: 234_567,
        paidBuzz: 1_000_000,
        byBuzzType: { yellow: 1_234_567 },
      },
    ],
    recent: [],
  },
  goods: {
    sales: {
      count: 1234,
      grossBuzz: 9_876_543,
      shareBuzz: 6_913_580,
      shareUsdCents: 691_358,
      grossUsdCents: 987_654,
      blueGrossBuzz: 10,
    },
    refunded: { count: 12, grossBuzz: 340 },
    byApp: [{ appBlockId: 'apb_long', count: 1234, shareBuzz: 6_913_580 }],
  },
  apps: [
    { appBlockId: 'apb_long', name: LONG_NAME, iconUrl: null, status: 'live' },
    { appBlockId: 'apb_two', name: 'Two', iconUrl: null, status: 'draft' },
  ],
};
const ANALYTICS = {
  range: { from: '2026-10-12T00:00:00.000Z', to: '2026-11-11T00:00:00.000Z', granularity: 'day' },
  notOwned: false,
  installs: { total: 123_456, active: 98_765, series: [] },
  runs: { count: 1_234_567, buzzSpent: 98_765_432, series: [{ bucket: '2026-11-10', value: 3 }] },
  buzzPurchased: { count: 3, buzzAmount: 1000, grossCents: 100 },
  engagement: {
    apiCalls: 99_999,
    activeUsers: 12_345,
    errorRate: 0,
    topScopes: [],
    topEndpoints: [],
  },
  views: { count: 7_654_321, uniqueViewers: 123_456, anonCount: 65_432 },
};
const APPS = [
  {
    id: 'apb_long',
    appName: null,
    blockId: 'b',
    displayName: LONG_NAME,
    liveStatus: 'live',
    iconUrl: null,
  },
  {
    id: 'apb_two',
    appName: null,
    blockId: 'c',
    displayName: 'Two',
    liveStatus: 'draft',
    iconUrl: null,
  },
];

const DESKTOP = { width: 1280, height: 900 } as const;

afterEach(async () => {
  await cleanup();
  document.documentElement.removeAttribute('data-mantine-color-scheme');
});

function assertRealCascade() {
  const evidence = cascadeEvidence();
  expect(evidence.tailwindFlexUtilityResolves, 'Tailwind did not load').toBe(true);
  expect(evidence.probeBoxSizing, 'Preflight did not load').toBe('border-box');
  expect(evidence.ruleCount, 'the cascade is too small to be the real one').toBeGreaterThan(1000);
}

/** No horizontal scroll: nothing on the page is wider than the window. */
function assertNoHorizontalOverflow(width: number) {
  expect(document.documentElement.scrollWidth, 'the page scrolls sideways').toBeLessThanOrEqual(
    width
  );
  const wide = Array.from(document.body.querySelectorAll<HTMLElement>('*'))
    .filter((el) => el.getBoundingClientRect().right > width + 0.5)
    .map((el) => el.dataset.testid ?? el.className.toString().slice(0, 40));
  expect(wide, 'elements extend past the right edge').toEqual([]);
}

/** The scripted network answers asynchronously: wait for the element before measuring. */
async function rendered(testId: string) {
  await expect
    .poll(() => document.querySelector(`[data-testid="${testId}"]`), { timeout: 5000 })
    .not.toBeNull();
  await nextLayout();
}

function el(testId: string) {
  const found = document.querySelector(`[data-testid="${testId}"]`);
  if (!found) throw new Error(`no [data-testid="${testId}"]`);
  return found;
}

describe('Apps Dashboard — Revenue at phone width', () => {
  test('360px: no horizontal scroll, and the card figures wrap BELOW the name', async () => {
    mocks.revenue = REVENUE;
    const { observed } = await renderAtViewport(
      withNetwork(<RevenuePanel />),
      NARROW_PHONE_VIEWPORT
    );
    expect(observed.width).toBe(360);
    assertRealCascade();
    await rendered('revenue-app-apb_long');
    await nextLayout();

    assertNoHorizontalOverflow(360);
    const name = box(el('revenue-app-apb_long-name'));
    const paid = box(el('revenue-app-apb_long-paid'));
    expect(paid.top, 'figures should wrap under the name on a phone').toBeGreaterThanOrEqual(
      name.bottom
    );
  });

  test('1280px: the same card keeps its figures on the name’s row (control)', async () => {
    mocks.revenue = REVENUE;
    await renderAtViewport(withNetwork(<RevenuePanel />), DESKTOP);
    assertRealCascade();
    await rendered('revenue-app-apb_long');
    await nextLayout();

    const name = box(el('revenue-app-apb_long-name'));
    const paid = box(el('revenue-app-apb_long-paid'));
    expect(paid.top).toBeLessThan(name.bottom);
    expect(paid.left).toBeGreaterThan(name.right);
  });

  test('360px: the per-app page’s daily history does not overflow', async () => {
    mocks.revenue = REVENUE;
    await renderAtViewport(
      withNetwork(<RevenuePanel appBlockId="apb_long" />),
      NARROW_PHONE_VIEWPORT
    );
    assertRealCascade();
    await rendered('author-fees-day-2026-11-11');
    await nextLayout();
    assertNoHorizontalOverflow(360);
    expect(box(el('author-fees-day-2026-11-11')).width).toBeGreaterThan(0);
  });

  test('dark scheme: the same layout, on dark surfaces (no hard-coded light colours)', async () => {
    mocks.revenue = REVENUE;
    await renderAtViewport(withNetwork(<RevenuePanel />), NARROW_PHONE_VIEWPORT);
    assertRealCascade();
    await rendered('revenue-app-apb_long');
    const card = el('revenue-app-apb_long');
    const light = getComputedStyle(card).backgroundColor;
    document.documentElement.setAttribute('data-mantine-color-scheme', 'dark');
    await nextLayout();
    const dark = getComputedStyle(card).backgroundColor;
    expect(light).toBe('rgb(255, 255, 255)');
    expect(dark, 'the card did not follow the dark scheme').not.toBe(light);
    assertNoHorizontalOverflow(360);
  });
});

describe('Apps Dashboard — Analytics at phone width', () => {
  test('360px: picker, tiles, chart and details fit without horizontal scroll', async () => {
    mocks.apps = APPS;
    mocks.analytics = ANALYTICS;
    await renderAtViewport(withNetwork(<AppAnalyticsPanel />), NARROW_PHONE_VIEWPORT);
    assertRealCascade();
    await rendered('analytics-picker-trigger');
    await rendered('analytics-tile-installs');
    await nextLayout();

    assertNoHorizontalOverflow(360);
    // Two tiles per row on a phone: installs and runs share a row, loads starts the next.
    const installs = box(el('analytics-tile-installs'));
    const runs = box(el('analytics-tile-runs'));
    const loads = box(el('analytics-tile-loads'));
    expect(runs.top).toBe(installs.top);
    expect(loads.top).toBeGreaterThan(installs.top);
  });

  test('360px: the open picker list fits the window and the trigger stays one row tall', async () => {
    mocks.apps = APPS;
    mocks.analytics = ANALYTICS;
    await renderAtViewport(withNetwork(<AppAnalyticsPanel />), NARROW_PHONE_VIEWPORT);
    assertRealCascade();
    await rendered('analytics-picker-trigger');
    const trigger = box(el('analytics-picker-trigger'));
    // One row: icon + name + badge, not a stack of cards.
    expect(trigger.height).toBeLessThan(80);
    (el('analytics-picker-trigger') as HTMLElement).click();
    await rendered('analytics-pick-apb_long');
    await nextLayout();
    assertNoHorizontalOverflow(360);
    const dropdown = box(el('analytics-picker-dropdown'));
    expect(dropdown.left).toBeGreaterThanOrEqual(0);
    expect(dropdown.right).toBeLessThanOrEqual(360);
    // The long name is clamped inside its option rather than widening the list.
    expect(box(el('analytics-pick-apb_long-name')).right).toBeLessThanOrEqual(dropdown.right);
  });

  test('dark scheme: the picker trigger follows the scheme', async () => {
    mocks.apps = APPS;
    mocks.analytics = ANALYTICS;
    await renderAtViewport(withNetwork(<AppAnalyticsPanel />), NARROW_PHONE_VIEWPORT);
    assertRealCascade();
    await rendered('analytics-picker-trigger');
    const trigger = el('analytics-picker-trigger');
    const light = getComputedStyle(trigger).backgroundColor;
    document.documentElement.setAttribute('data-mantine-color-scheme', 'dark');
    await nextLayout();
    const dark = getComputedStyle(trigger).backgroundColor;
    expect(light).toBe('rgb(255, 255, 255)');
    expect(dark, 'the trigger did not follow the dark scheme').not.toBe(light);
    assertNoHorizontalOverflow(360);
  });

  test('1280px: the four tiles share one row (control)', async () => {
    mocks.apps = APPS;
    mocks.analytics = ANALYTICS;
    await renderAtViewport(withNetwork(<AppAnalyticsPanel />), DESKTOP);
    assertRealCascade();
    await rendered('analytics-tile-users');
    await nextLayout();

    const tops = ['installs', 'runs', 'loads', 'users'].map(
      (t) => box(el(`analytics-tile-${t}`)).top
    );
    expect(new Set(tops).size).toBe(1);
  });
});

/**
 * REGRESSION: an author with dozens of apps saw no figures without scrolling. The old picker
 * was a grid of one card per app ABOVE the tiles, so the first tile's offset grew with the app
 * count (measured live with ~34 apps: the first tile at y≈1993px on a 1154px-tall window). The
 * picker is now one trigger row whatever the count.
 *
 * Uses only test ids both the old and the new panel render (`analytics-app-picker`,
 * `analytics-tile-installs`), so the same case runs against either and goes red on the grid.
 */
describe('Apps Dashboard — Analytics with many apps', () => {
  const MANY_APPS = Array.from({ length: 40 }, (_, i) => ({
    id: `apb_${i}`,
    appName: null,
    blockId: `b${i}`,
    displayName: `Generated App Number ${i}`,
    liveStatus: i % 3 === 0 ? 'draft' : 'live',
    iconUrl: null,
  }));
  const VIEW = { width: 1280, height: 800 } as const;

  for (const viewport of [VIEW, NARROW_PHONE_VIEWPORT]) {
    test(`${viewport.width}px, 40 apps: the first stat tile sits within the first screen`, async () => {
      mocks.apps = MANY_APPS;
      mocks.analytics = ANALYTICS;
      await renderAtViewport(
        withNetwork(
          <div data-testid="panel-root">
            <AppAnalyticsPanel />
          </div>
        ),
        viewport
      );
      assertRealCascade();
      // The picker renders only once `getMyApps` has answered with at least one app, so waiting
      // for it proves the app list arrived before we measure. It does NOT count the 40 apps;
      // the component test pins that every app is listed.
      await rendered('analytics-app-picker');
      await rendered('analytics-tile-installs');
      await nextLayout();

      const panelTop = box(el('panel-root')).top;
      const tile = box(el('analytics-tile-installs'));
      expect(tile.top - panelTop, 'the first tile is pushed below the picker').toBeLessThan(
        viewport.width === VIEW.width ? 600 : 300
      );
      expect(tile.bottom, 'the first tile is not on the first screen').toBeLessThanOrEqual(
        viewport.height
      );
      assertNoHorizontalOverflow(viewport.width);
    });
  }
});
