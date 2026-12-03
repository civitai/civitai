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
  return undefined;
};
const reads = (path: string) => sent.filter((p) => p === path).length;

// The two reads a claim must refresh, mounted as the event page mounts them.
function ClaimStarter() {
  trpc.treeFarm.getMine.useQuery();
  trpc.user.getCosmetics.useQuery();
  const { claim } = useClaimStarter();
  return (
    <button type="button" onClick={() => claim(1)}>
      Keep
    </button>
  );
}

describe('claiming a starter', () => {
  // The hang draft draws the ornament from user.getCosmetics; a claim that only re-reads the
  // event's own list leaves the new starter undrawable until a reload.
  test("re-reads the owned cosmetics as well as the event's list", async () => {
    renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <ClaimStarter />
      </ScriptedTrpcNetwork>,
      { user: { id: 1 } }
    );
    await expect.poll(() => reads('user.getCosmetics')).toBe(1);
    await expect.poll(() => reads('treeFarm.getMine')).toBe(1);

    await page.getByRole('button', { name: 'Keep' }).click();

    await expect.poll(() => reads('treeFarm.claimStarter')).toBe(1);
    await expect.poll(() => reads('treeFarm.getMine')).toBe(2);
    await expect.poll(() => reads('user.getCosmetics')).toBe(2);
  });
});
