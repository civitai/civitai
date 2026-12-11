import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { useRefreshAfterHang } from '~/components/Events/TreeFarm/tree-farm.hang';
import type { TreeFarmTree } from '~/components/Events/TreeFarm/tree-farm.types';
import { trpc } from '~/utils/trpc';

const TREE = 77;
const sent: string[] = [];
const answer = (path: string): unknown => {
  sent.push(path);
  if (path === 'placement.createSticker') return {};
  if (path === 'treeFarm.getMine')
    return { starterCosmeticId: null, ornaments: [], readyToday: 1, nextResetAt: null };
  if (path === 'treeFarm.getReadyCount') return 1;
  return undefined;
};
const reads = (path: string) => sent.filter((p) => p === path).length;

// The line section's hook, with the site strip's count mounted beside it.
function HangOnTree() {
  useRefreshAfterHang([{ imageId: TREE } as TreeFarmTree]);
  trpc.treeFarm.getMine.useQuery();
  trpc.treeFarm.getReadyCount.useQuery();
  const place = trpc.placement.createSticker.useMutation();
  return (
    <button type="button" onClick={() => place.mutate({ imageId: TREE } as never)}>
      Hang
    </button>
  );
}

describe('hanging an ornament on a tree', () => {
  test("re-reads the player's ornaments and the strip's ready count", async () => {
    renderWithProviders(
      <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
        <HangOnTree />
      </ScriptedTrpcNetwork>,
      { user: { id: 1 } }
    );
    await expect.poll(() => reads('treeFarm.getMine')).toBe(1);
    await expect.poll(() => reads('treeFarm.getReadyCount')).toBe(1);

    await page.getByRole('button', { name: 'Hang' }).click();

    await expect.poll(() => reads('placement.createSticker')).toBe(1);
    await expect.poll(() => reads('treeFarm.getMine')).toBe(2);
    await expect.poll(() => reads('treeFarm.getReadyCount')).toBe(2);
  });
});
