import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { TreeFarmOrnamentTray } from '~/components/Events/TreeFarm/TreeFarmOrnamentTray';
import type { TreeFarmMine, TreeFarmTree } from '~/components/Events/TreeFarm/tree-farm.types';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';

const IMAGE_ID = 701;

const tree: TreeFarmTree = {
  treeId: 1,
  slot: 1,
  number: 1,
  imageId: IMAGE_ID,
  postId: 1,
  image: null,
  ornaments: 0,
  status: 'line',
  shipsAt: null,
};

const mine: TreeFarmMine = {
  starterCosmeticId: 5,
  ornaments: [
    {
      cosmeticId: 5,
      name: 'Bauble',
      url: null,
      shape: null,
      color: null,
      tier: null,
      hungToday: false,
    },
  ],
  readyToday: 1,
  nextResetAt: new Date('2026-12-10T00:00:00Z'),
};

const answer = (path: string) =>
  path === 'event.getAccess' ? 'open' : path === 'treeFarm.getMine' ? mine : undefined;

function renderTray() {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <TreeFarmOrnamentTray tree={tree} />
    </ScriptedTrpcNetwork>,
    { user: { id: 1 } }
  );
}

const hanging = () =>
  useStickerPlacementDraftStore.setState({
    targetImageId: IMAGE_ID,
    drafts: [
      {
        id: 'draft-1',
        imageId: IMAGE_ID,
        cosmeticId: 5,
        x: 0.5,
        y: 0.5,
        scale: 0.1,
        rotation: 0,
        flip: false,
        opacity: 1,
      },
    ],
    selectedDraftId: 'draft-1',
    previewing: false,
  });

afterEach(() => {
  useStickerPlacementDraftStore.setState({
    targetImageId: null,
    drafts: [],
    selectedDraftId: null,
    previewing: false,
  });
});

// The tree has its own tray rather than the sticker placement bar, so without this
// toggle the ornament's handles cannot be hidden while it is being hung.
describe('the ornament tray while hanging', () => {
  test('hides and restores the draft controls', async () => {
    hanging();
    await renderTray();

    await page.getByRole('button', { name: 'Hide controls' }).click();
    await expect.element(page.getByRole('button', { name: 'Show controls' })).toBeVisible();
    expect(useStickerPlacementDraftStore.getState().previewing).toBe(true);

    await page.getByRole('button', { name: 'Show controls' }).click();
    await expect.element(page.getByRole('button', { name: 'Hide controls' })).toBeVisible();
    expect(useStickerPlacementDraftStore.getState().previewing).toBe(false);
  });

  test('offers no toggle before an ornament is picked up', async () => {
    await renderTray();
    await expect.element(page.getByRole('button', { name: 'Hang an ornament' })).toBeVisible();
    await expect
      .element(page.getByRole('button', { name: 'Hide controls' }))
      .not.toBeInTheDocument();
  });
});
