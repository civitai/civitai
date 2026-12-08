import { useState } from 'react';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { TreeFarmGoalSection } from '~/components/Events/TreeFarm/TreeFarmGoalSection';
import type {
  TreeFarmGoal,
  TreeFarmMilestone,
  TreeFarmMyMilestone,
} from '~/components/Events/TreeFarm/tree-farm.types';
import { trpc } from '~/utils/trpc';

const rung = (id: string, at: number, reached: boolean): TreeFarmMilestone => ({
  id,
  at,
  reached,
  cosmetic: null,
  claimUrl: null,
  claimsCloseAt: new Date('2027-01-08T00:00:00Z'),
});

const goal = (treesShipped: number): TreeFarmGoal => ({
  treesShipped,
  claimsCloseAt: new Date('2027-01-08T00:00:00Z'),
  milestones: [rung('m1', 10, treesShipped >= 10), rung('m2', 50, treesShipped >= 50)],
  lockedMilestones: [],
});

const mineFor = (reason: TreeFarmMyMilestone['reason']): TreeFarmMyMilestone[] => [
  {
    id: 'm1',
    cosmeticId: 11,
    claimable: reason === 'claimable',
    claimed: reason === 'claimed',
    reason,
  },
];

const noop = () => undefined;

function renderSection(mine: TreeFarmMyMilestone[], signedIn: boolean) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined} staleTime={Infinity}>
      <TreeFarmGoalSection goal={goal(12)} mine={mine} signedIn={signedIn} onClaimed={noop} />
    </ScriptedTrpcNetwork>
  );
}

const claimButton = () => page.getByRole('button', { name: 'Claim' });

describe('the community goal Claim', () => {
  test('is offered only to a signed-in viewer whose reward is claimable', async () => {
    const claimable = await renderSection(mineFor('claimable'), true);
    await expect.element(claimButton()).toBeVisible();
    await claimable.unmount();

    const signedOut = await renderSection(mineFor('claimable'), false);
    await expect.element(page.getByText('Unlocked at 10', { exact: false })).toBeVisible();
    await expect.element(claimButton()).not.toBeInTheDocument();
    await signedOut.unmount();

    const notEligible = await renderSection(mineFor('not-eligible'), true);
    await expect.element(page.getByText('Unlocked at 10', { exact: false })).toBeVisible();
    await expect.element(claimButton()).not.toBeInTheDocument();
    await expect.element(page.getByText('Claimed', { exact: true })).not.toBeInTheDocument();
    await notEligible.unmount();
  });

  test('says Claimed, with no button, once the reward is theirs', async () => {
    await renderSection(mineFor('claimed'), true);
    await expect.element(page.getByText('Claimed', { exact: true })).toBeVisible();
    await expect.element(claimButton()).not.toBeInTheDocument();
  });

  test("re-reads the viewer's milestones once when a new rung is reached", async () => {
    const sent: string[] = [];
    const answer = (path: string) => {
      sent.push(path);
      return path === 'treeFarm.getMyMilestones' ? mineFor('not-eligible') : undefined;
    };
    const reads = () => sent.filter((p) => p === 'treeFarm.getMyMilestones').length;

    function Page() {
      const [shipped, setShipped] = useState(12);
      const mine = trpc.treeFarm.getMyMilestones.useQuery();
      return (
        <>
          <button type="button" onClick={() => setShipped((n) => n + 1)}>
            Ship one
          </button>
          <button type="button" onClick={() => setShipped(50)}>
            Ship to 50
          </button>
          <TreeFarmGoalSection
            goal={goal(shipped)}
            mine={mine.data ?? []}
            signedIn
            onClaimed={noop}
          />
        </>
      );
    }

    await renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <Page />
      </ScriptedTrpcNetwork>,
      { user: { id: 1 } }
    );
    await expect.poll(reads).toBe(1);

    // A ship that opens no rung re-reads nothing.
    await page.getByRole('button', { name: 'Ship one' }).click();
    await expect.element(page.getByText(/^13\s*\/\s*50 trees shipped$/)).toBeVisible();
    expect(reads()).toBe(1);

    await page.getByRole('button', { name: 'Ship to 50' }).click();
    await expect.poll(reads).toBe(2);
  });
});

describe('a nameplate reward', () => {
  const withNameplate: TreeFarmGoal = {
    ...goal(12),
    milestones: [
      {
        ...rung('m1', 10, true),
        cosmetic: { id: 11, name: 'Evergreen Nameplate', type: 'NamePlate', data: {} },
      },
    ],
  };
  const renderNameplate = (user?: { id: number; username: string }) =>
    renderWithProviders(
      <ScriptedTrpcNetwork answer={() => undefined} staleTime={Infinity}>
        <TreeFarmGoalSection goal={withNameplate} mine={[]} signedIn={!!user} onClaimed={noop} />
      </ScriptedTrpcNetwork>,
      { user }
    );

  test("previews on the viewer's own name", async () => {
    await renderNameplate({ id: 5, username: 'holly_jolly' });
    await expect.element(page.getByText('holly_jolly')).toBeVisible();
    await expect.element(page.getByText('Sample Text')).not.toBeInTheDocument();
  });

  test('previews on a placeholder when signed out', async () => {
    await renderNameplate();
    await expect.element(page.getByText('Your name')).toBeVisible();
  });
});

describe('the locked milestones', () => {
  test('list each later rung by name and kind, marked Locked, with no target', async () => {
    await renderWithProviders(
      <ScriptedTrpcNetwork answer={() => undefined} staleTime={Infinity}>
        <TreeFarmGoalSection
          goal={{
            ...goal(12),
            lockedMilestones: [
              {
                id: 'frame-anim',
                name: 'Tree Farm Twinkle Frame (Animated)',
                type: 'ProfileDecoration',
              },
              { id: 'badge-anim', name: 'Tree Farm Badge (Animated)', type: 'Badge' },
            ],
          }}
          mine={[]}
          signedIn
          onClaimed={noop}
        />
      </ScriptedTrpcNetwork>
    );
    const rows = page.getByTestId('locked-milestone');
    await expect
      .element(rows.nth(0))
      .toHaveTextContent(/^\?Tree Farm Twinkle FrameAnimated Avatar FrameLocked$/);
    await expect.element(rows.nth(1)).toHaveTextContent(/^\?Tree Farm BadgeAnimated BadgeLocked$/);
    expect(rows.elements()).toHaveLength(2);
  });
});
