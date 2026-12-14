import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { useClaimStarter } from '~/components/Events/TreeFarm/tree-farm.data';
import { trpc } from '~/utils/trpc';

const sent: string[] = [];
const answer = (path: string): unknown => {
  sent.push(path);
  if (path === 'treeFarm.claimStarter') return { ok: true };
  if (path === 'treeFarm.getMine')
    return { starterCosmeticId: null, ornaments: [], readyToday: 0, nextResetAt: null };
  if (path === 'user.getCosmetics') return { sticker: [] };
  if (path === 'treeFarm.getReadyCount') return 0;
  return undefined;
};
const reads = (path: string) => sent.filter((p) => p === path).length;

// The reads a claim must refresh, mounted as the event page and the site strip mount them.
function ClaimStarter() {
  trpc.treeFarm.getMine.useQuery();
  trpc.user.getCosmetics.useQuery();
  trpc.treeFarm.getReadyCount.useQuery();
  const { claim } = useClaimStarter();
  return (
    <button type="button" onClick={() => claim(1)}>
      Keep
    </button>
  );
}

describe('claiming a starter', () => {
  test("re-reads the owned cosmetics, the event's list and the strip's ready count", async () => {
    renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <ClaimStarter />
      </ScriptedTrpcNetwork>,
      { user: { id: 1 } }
    );
    await expect.poll(() => reads('user.getCosmetics')).toBe(1);
    await expect.poll(() => reads('treeFarm.getMine')).toBe(1);
    await expect.poll(() => reads('treeFarm.getReadyCount')).toBe(1);

    await page.getByRole('button', { name: 'Keep' }).click();

    await expect.poll(() => reads('treeFarm.claimStarter')).toBe(1);
    await expect.poll(() => reads('treeFarm.getMine')).toBe(2);
    await expect.poll(() => reads('user.getCosmetics')).toBe(2);
    await expect.poll(() => reads('treeFarm.getReadyCount')).toBe(2);
  });
});
