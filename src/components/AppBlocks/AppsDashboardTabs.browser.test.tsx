import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import {
  AppsDashboardTabs,
  parseAppsDashboardTab,
  type AppsDashboardTab,
} from '~/components/AppBlocks/AppsDashboardTabs';
import { RevenuePanel } from '~/components/AppBlocks/RevenuePanel';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';

/**
 * The Apps Dashboard's opening tab. A creator whose apps have earned nothing (every free
 * app) opens on Analytics; one with earnings opens on Revenue. Real `~/utils/trpc` hooks and
 * cache; only the network is replaced, so `getMyRevenue` is answered (or left pending) per
 * test and the opening tab is derived from the same read the Revenue tab renders.
 */

const bucket = (count: number, feeBuzz: number) => ({ count, feeBuzz, byBuzzType: {} });
const fees = (accrued = 0, settled = 0) => ({
  accrued: bucket(accrued, accrued * 5),
  settled: bucket(settled, settled * 5),
  byApp: [],
  daily: [],
  recent: [],
  paidWindowDays: 90,
});
const goods = (sales = 0) => ({
  sales: {
    count: sales,
    grossBuzz: sales * 10,
    shareBuzz: sales * 7,
    shareUsdCents: 0,
    grossUsdCents: 1,
    blueGrossBuzz: 0,
  },
  refunded: { count: 0, grossBuzz: 0 },
  byApp: [],
});

const io = { revenue: undefined as unknown, revenueOps: 0 };

beforeEach(() => {
  io.revenue = undefined;
  io.revenueOps = 0;
});

const answer = (path: string): unknown => {
  if (path === 'blocks.getMyRevenue') {
    io.revenueOps++;
    return io.revenue;
  }
  return undefined;
};

function renderTabs(requestedTab?: AppsDashboardTab, revenue = <p>revenue-panel</p>) {
  // `Infinity` is the app's global query staleTime (`~/utils/trpc`); the request count
  // below depends on it.
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <AppsDashboardTabs
        requestedTab={requestedTab}
        revenue={revenue}
        analytics={<p>analytics-panel</p>}
      />
    </ScriptedTrpcNetwork>
  );
}

const tab = (name: 'Revenue' | 'Analytics') => page.getByRole('tab', { name, exact: true });

async function expectSelected(name: 'Revenue' | 'Analytics') {
  const other = name === 'Revenue' ? 'Analytics' : 'Revenue';
  await expect.element(tab(name)).toHaveAttribute('aria-selected', 'true');
  await expect.element(tab(other)).toHaveAttribute('aria-selected', 'false');
  await expect.element(page.getByText(`${name.toLowerCase()}-panel`)).toBeInTheDocument();
  expect(page.getByText(`${other.toLowerCase()}-panel`).elements()).toHaveLength(0);
}

describe('AppsDashboardTabs — opening tab follows earnings', () => {
  test('no earnings: opens on Analytics', async () => {
    io.revenue = { authorFees: fees(), goods: goods() };
    renderTabs();
    await expectSelected('Analytics');
  });

  test('author-fee earnings: opens on Revenue', async () => {
    io.revenue = { authorFees: fees(1, 0), goods: goods() };
    renderTabs();
    await expectSelected('Revenue');
  });

  test('paid author fees only: opens on Revenue', async () => {
    io.revenue = { authorFees: fees(0, 3), goods: goods() };
    renderTabs();
    await expectSelected('Revenue');
  });

  test('digital-goods sales only: opens on Revenue', async () => {
    io.revenue = { authorFees: fees(), goods: goods(2) };
    renderTabs();
    await expectSelected('Revenue');
  });

  test('unmeasured (unavailable) payload: stays on Revenue, whose notice says so', async () => {
    io.revenue = { authorFees: fees(), goods: goods(), unavailable: 'notEntitled' };
    renderTabs();
    await expectSelected('Revenue');
  });

  test('unreadable goods rail with zero fees: stays on Revenue (unknown, not zero)', async () => {
    io.revenue = { authorFees: fees(), goods: { ...goods(), unavailable: 'unreadable' } };
    renderTabs();
    await expectSelected('Revenue');
  });

  test('while earnings are loading: no tab is rendered, so none can flash', async () => {
    io.revenue = undefined; // never answered
    renderTabs();
    await expect.element(page.getByTestId('apps-dashboard-tabs-loading')).toBeInTheDocument();
    await expect.poll(() => io.revenueOps).toBe(1);
    expect(page.getByRole('tab').elements()).toHaveLength(0);
  });
});

describe('AppsDashboardTabs — ?tab= overrides the default', () => {
  test('?tab=revenue with no earnings opens on Revenue', async () => {
    io.revenue = { authorFees: fees(), goods: goods() };
    renderTabs('revenue');
    await expectSelected('Revenue');
  });

  test('?tab=analytics with earnings opens on Analytics, without waiting on revenue', async () => {
    io.revenue = undefined; // never answered: an explicit tab must not wait on it
    renderTabs('analytics');
    await expectSelected('Analytics');
    expect(io.revenueOps).toBe(0);
  });

  test('parseAppsDashboardTab accepts only the two tab ids', () => {
    expect(parseAppsDashboardTab('revenue')).toBe('revenue');
    expect(parseAppsDashboardTab('analytics')).toBe('analytics');
    expect(parseAppsDashboardTab('Analytics')).toBeUndefined();
    expect(parseAppsDashboardTab(['analytics'])).toBeUndefined();
    expect(parseAppsDashboardTab(undefined)).toBeUndefined();
  });
});

describe('AppsDashboardTabs — the default reuses the Revenue tab’s read', () => {
  test('the real RevenuePanel mounts on the cached answer: one getMyRevenue request', async () => {
    io.revenue = { authorFees: fees(1, 0), goods: goods() };
    renderTabs(undefined, <RevenuePanel />);
    // The panel's headline rendered from the cached payload (one pending fee).
    await expect.element(page.getByTestId('author-fees-pending-buzz')).toHaveTextContent(/^5$/);
    expect(io.revenueOps).toBe(1);
  });
});
