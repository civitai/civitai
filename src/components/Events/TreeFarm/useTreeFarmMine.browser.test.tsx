import { describe, expect, test } from 'vitest';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { useTreeFarmMine } from '~/components/Events/TreeFarm/tree-farm.data';

const sent: string[] = [];
let nextReadyAt: Date | null = null;
const answer = (path: string): unknown => {
  sent.push(path);
  if (path === 'treeFarm.getMine')
    return { starterCosmeticId: null, ornaments: [], readyToday: 0, nextReadyAt };
  return undefined;
};
const reads = () => sent.filter((p) => p === 'treeFarm.getMine').length;

function Mine() {
  useTreeFarmMine();
  return null;
}

describe('useTreeFarmMine', () => {
  // getMine never goes stale on its own, so an open page would keep a recharged ornament greyed out.
  test('re-reads once the soonest recharging ornament is ready', async () => {
    nextReadyAt = new Date(Date.now() + 1500);
    renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <Mine />
      </ScriptedTrpcNetwork>,
      { user: { id: 1 } }
    );
    await expect.poll(() => reads()).toBe(1);
    nextReadyAt = null;
    // Not before it is ready.
    await new Promise((r) => setTimeout(r, 800));
    expect(reads()).toBe(1);
    await expect.poll(() => reads(), { timeout: 4000 }).toBe(2);
  });
});
