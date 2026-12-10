import { afterEach, describe, expect, test } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { page, userEvent } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { useNavBannersDismissed } from '~/components/AppLayout/NavAnnouncementSlot/nav-banners-dismissed';
import { TreeFarmHomeHeader } from '~/components/Events/TreeFarm/TreeFarmHomeHeader';
import type { TreeFarmGoal, TreeFarmLine } from '~/components/Events/TreeFarm/tree-farm.types';
import { TREE_FARM_EVENT } from '~/components/Events/TreeFarm/tree-farm.types';
import { eventHomeBlockDismissId } from '~/components/HomeBlocks/scored-event-home-block.utils';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { TREE_ORNAMENT_SCALE } from '~/shared/constants/treefarm2026.constants';

import '~/styles/globals.css';

const line: TreeFarmLine = {
  capacity: 20,
  liveTopic: null,
  treesShipped: 12,
  trees: [],
  ornamentScale: TREE_ORNAMENT_SCALE,
};
const goal: TreeFarmGoal = {
  treesShipped: 12,
  claimsCloseAt: new Date('2027-01-08T00:00:00Z'),
  milestones: [
    {
      id: 'm1',
      at: 50,
      reached: false,
      cosmetic: null,
      claimUrl: null,
      claimsCloseAt: new Date('2027-01-08T00:00:00Z'),
    },
  ],
  lockedMilestones: [],
};
const answer = (path: string) =>
  path === 'treeFarm.getLine' ? line : path === 'treeFarm.getGoal' ? goal : undefined;

// The dismissed list lives in a module store for the tab, so the tests run in order on one list.
function Home() {
  const { dismiss } = useNavBannersDismissed();
  return (
    <ScriptedTrpcNetwork answer={answer}>
      <SignalProvider>
        <IntersectionObserverProvider>
          <MasonryProvider>
            <TreeFarmHomeHeader />
          </MasonryProvider>
        </IntersectionObserverProvider>
        <button onClick={() => dismiss(eventHomeBlockDismissId(TREE_FARM_EVENT))}>old hide</button>
      </SignalProvider>
    </ScriptedTrpcNetwork>
  );
}

const banner = () => page.getByTestId('tree-farm-home-header');
const bar = () => page.getByTestId('tree-farm-home-collapsed');

afterEach(async () => {
  await cleanup();
});

describe('the Tree Farm home block', () => {
  test('X minimizes the banner to a bar with Show and no close, and Show opens it again', async () => {
    renderWithProviders(<Home />);
    await expect.element(banner()).toBeVisible();

    await userEvent.click(page.getByRole('button', { name: 'Collapse the Tree Farm' }));
    await expect.element(bar()).toBeVisible();
    await expect.element(bar()).toHaveTextContent('12 / 50 trees shipped');
    expect(banner().query()).toBeNull();
    expect(bar().getByRole('button').all()).toHaveLength(1);

    await userEvent.click(page.getByRole('button', { name: 'Show' }));
    await expect.element(banner()).toBeVisible();
    expect(bar().query()).toBeNull();
  });

  test('a viewer whose cookie holds the old hide entry gets the bar, and Show opens it', async () => {
    renderWithProviders(<Home />);
    await expect.element(banner()).toBeVisible();
    await userEvent.click(page.getByRole('button', { name: 'old hide' }));
    await expect.element(bar()).toBeVisible();
    expect(banner().query()).toBeNull();

    await userEvent.click(page.getByRole('button', { name: 'Show' }));
    await expect.element(banner()).toBeVisible();
  });
});
