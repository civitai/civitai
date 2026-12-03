import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as Trpc from '~/utils/trpc';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';
import { useClaimStarter } from '~/components/Events/TreeFarm/tree-farm.data';

const { invalidated } = vi.hoisted(() => ({ invalidated: [] as string[] }));

vi.mock('~/utils/trpc', async (importOriginal) => {
  const invalidate = (name: string) => async () => void invalidated.push(name);
  return {
    ...(await importOriginal<typeof Trpc>()),
    trpc: makeTrpcProxy(
      {
        'treeFarm.claimStarter': {
          // The server answers the claim; what the hook does next is what is measured.
          useMutation: (options: { onSuccess: () => Promise<unknown> }) => ({
            mutate: () => void options.onSuccess(),
            isPending: false,
          }),
        },
      },
      {
        useUtils: () => ({
          treeFarm: { getMine: { invalidate: invalidate('treeFarm.getMine') } },
          user: { getCosmetics: { invalidate: invalidate('user.getCosmetics') } },
        }),
      }
    ),
  };
});

function ClaimButton() {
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
    renderWithProviders(<ClaimButton />, { user: { id: 1 } });
    await page.getByRole('button', { name: 'Keep' }).click();
    await expect
      .poll(() => [...invalidated].sort())
      .toEqual(['treeFarm.getMine', 'user.getCosmetics']);
  });
});
