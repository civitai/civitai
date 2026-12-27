import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { BUZZ_BALANCE_STORAGE_KEY } from '~/components/Buzz/buzz-balance-reuse';
import { dialogStore } from '~/components/Dialog/dialogStore';
import TreeFarmPlantDialog from '~/components/Events/TreeFarm/TreeFarmPlantDialog';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';

// A dialog that disables a "Pay with" option when that account's balance is under the price. With
// `buzzBalanceReuse` on, a reused balance lower than the server's (Buzz bought in a tab that was not
// connected) must not keep the option disabled: the dialog refetches it on mount. The fakes are the
// network (the tRPC wire) and the browser's real localStorage.

const viewer = { id: 990000201, username: 'planter' };
const PRICE = 1000;

let wire: ReturnType<typeof installTrpcWire> | undefined;
beforeEach(() => localStorage.clear());
afterEach(() => {
  wire?.restore();
  localStorage.clear();
});

function open(buzzBalanceReuse: boolean) {
  // Stored 30 s ago, before the purchase: 100 Blue. The server now has 5,000.
  localStorage.setItem(
    BUZZ_BALANCE_STORAGE_KEY,
    JSON.stringify({
      userId: viewer.id,
      at: Date.now() - 30_000,
      balance: { yellow: 0, green: 0, blue: 100 },
    })
  );
  wire = installTrpcWire({
    'buzz.getBuzzAccount': () => ({ yellow: 0, green: 0, blue: 5000 }),
    'treeFarm.getPrivatePlantPrice': () => ({ price: PRICE, farmFull: false }),
  });
  dialogStore.trigger({ component: TreeFarmPlantDialog, props: {} });
  renderWithTrpcWire(<></>, {
    viewer,
    flags: { buzz: true, treeFarm2026Private: true, buzzBalanceReuse },
  });
}

const blueOption = () => page.getByTestId('tree-farm-pay-blue');
const balanceCalls = () => wire?.callsTo('buzz.getBuzzAccount').length;

describe('TreeFarmPlantDialog "Pay with" under buzzBalanceReuse', () => {
  test('on: a reused balance under the price is refetched, and the option it disabled is enabled', async () => {
    open(true);
    await expect.element(blueOption()).toBeVisible();
    await expect.element(blueOption()).toBeEnabled();
    expect(balanceCalls()).toBe(1);
  });

  test('off: the balance is fetched once, as before, and the option is enabled', async () => {
    open(false);
    await expect.element(blueOption()).toBeEnabled();
    expect(balanceCalls()).toBe(1);
  });
});
