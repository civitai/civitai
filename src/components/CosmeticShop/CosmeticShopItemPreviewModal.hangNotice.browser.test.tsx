import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { installTrpcWire, renderWithTrpcWire } from '../../../test/trpcWireHarness';
import { CosmeticShopItemPreviewModal } from '~/components/CosmeticShop/CosmeticShopItemPreviewModal';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';
import type { CosmeticShopItemGetById } from '~/types/router';

const BUYER = { id: 7, username: 'ornament_buyer' };
const ORNAMENT = {
  id: 31,
  name: 'Glass Star',
  type: 'Sticker',
  data: { event: TREE_FARM_2026_EVENT, ornament: true, url: 'glass-star' },
  creator: { id: 5 },
};
const shopItem = {
  id: 1,
  title: 'Glass Star',
  unitAmount: 500,
  availableQuantity: null,
  availableFrom: null,
  meta: {},
  cosmetic: ORNAMENT,
} as unknown as CosmeticShopItemGetById;

let wire: ReturnType<typeof installTrpcWire> | undefined;
let mounted: { unmount: () => void } | undefined;
afterEach(() => {
  mounted?.unmount();
  wire?.restore();
  mounted = wire = undefined;
});

async function openPreview(canHang: boolean) {
  wire = installTrpcWire({
    'treeFarm.getCanHang': () => ({ canHang }),
    'user.getCosmetics': () => ({}),
    'cosmetic.getStickerBalances': () => [],
    'buzz.getBuzzAccount': () => ({ yellow: 10000, green: 0, blue: 0, red: 0 }),
    'event.getNavBanners': () => [],
  });
  mounted = await renderWithTrpcWire(<div />, { viewer: BUYER, flags: { buzz: true } });
  dialogStore.trigger({
    id: 'hang-notice-test',
    component: CosmeticShopItemPreviewModal,
    props: { shopItem },
  });
  await expect.element(page.getByRole('button', { name: /Purchase/ })).toBeVisible();
}

describe('the shop preview of a Tree Farm ornament', () => {
  test("warns a buyer whose account can't hang, and still lets them buy", async () => {
    await openPreview(false);
    await expect
      .element(page.getByTestId('tree-farm-hang-notice'))
      .toHaveTextContent(/can't hang ornaments/);
    await expect.element(page.getByRole('button', { name: /Purchase/ })).toBeEnabled();
  });

  test('shows a buyer who can hang no notice', async () => {
    await openPreview(true);
    await expect.poll(() => wire?.callsTo('treeFarm.getCanHang').length).toBeGreaterThan(0);
    await expect.element(page.getByTestId('tree-farm-hang-notice')).not.toBeInTheDocument();
  });
});
