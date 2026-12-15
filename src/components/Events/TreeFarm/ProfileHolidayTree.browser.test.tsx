import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { ProfileHolidayTree } from '~/components/Events/TreeFarm/ProfileHolidayTree';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import type { TreeFarmMine } from '~/components/Events/TreeFarm/tree-farm.types';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import type { RouterOutput } from '~/types/router';

const OWNER = { id: 3, username: 'tree_owner' };
const VISITOR = { id: 7, username: 'visitor' };
const TREE_IMAGE = 11;

const ornament = (cosmeticId: number, name: string) => ({
  cosmeticId,
  name,
  url: null,
  shape: null,
  color: null,
  tier: null,
  hungToday: false,
  readyAt: null,
});

const profileTree = {
  tree: {
    treeId: 1,
    slot: 0,
    number: 0,
    imageId: TREE_IMAGE,
    postId: 12,
    ornaments: 0,
    status: 'line',
    shipsAt: null,
    image: { id: TREE_IMAGE, url: 'tree', width: 512, height: 768, nsfwLevel: 1, type: 'image' },
  },
  ornaments: [{ cosmeticId: 90, url: null }],
  ornamentsHung: 0,
  treesHelpedShip: 0,
  liveTopic: null,
} as unknown as NonNullable<RouterOutput['treeFarm']['getProfileTree']>;

const visitorsOwn: TreeFarmMine = {
  starterCosmeticId: 5,
  ornaments: [ornament(5, 'Bauble')],
  readyToday: 1,
  nextReadyAt: null,
};

let wire: ReturnType<typeof installTrpcWire> | undefined;
let mounted: { unmount: () => void } | undefined;
afterEach(() => {
  mounted?.unmount();
  wire?.restore();
  mounted = wire = undefined;
  useStickerPlacementDraftStore.setState({
    targetImageId: null,
    drafts: [],
    selectedDraftId: null,
  });
});

async function renderAs(viewer: typeof OWNER, mine: TreeFarmMine = visitorsOwn) {
  wire = installTrpcWire({
    'event.getAccess': () => 'open',
    'treeFarm.getProfileTree': () => profileTree,
    'treeFarm.getMine': () => mine,
    // The tray drafts only an ornament the viewer's cosmetics hold.
    'user.getCosmetics': () => ({
      sticker: [
        {
          id: 5,
          name: 'Bauble',
          data: { slug: 'bauble', url: 'bauble', event: 'treefarm2026', ornament: true },
          obtainedAt: new Date(),
          createdById: null,
          flags: 0,
        },
      ],
    }),
  });
  mounted = await renderWithTrpcWire(
    <SignalProvider>
      <IntersectionObserverProvider>
        <ProfileHolidayTree
          userId={OWNER.id}
          username={OWNER.username}
          isOwner={viewer.id === OWNER.id}
        />
      </IntersectionObserverProvider>
    </SignalProvider>,
    { viewer, flags: { treeFarm2026Profile: true } }
  );
}

// Ellie, as a visitor, read the unheaded tray under "Their ornaments" as more of the owner's
// collection and found no way to hang. The heading is the fix: keep it unless the tray moves.
describe('a visitor on a profile tree', () => {
  test('sees their own ornaments headed as theirs to hang, and a tap drafts one on the tree', async () => {
    await renderAs(VISITOR);

    await expect.element(page.getByText('Your ornaments: tap one to hang it here')).toBeVisible();
    await page.getByRole('button', { name: /^Hang / }).click();

    await expect
      .poll(() =>
        useStickerPlacementDraftStore.getState().drafts.map((d) => [d.imageId, d.cosmeticId])
      )
      .toEqual([[TREE_IMAGE, 5]]);
    expect(useStickerPlacementDraftStore.getState().targetImageId).toBe(TREE_IMAGE);
  });

  test('the owner gets the owner heading, not the visitor one', async () => {
    await renderAs(OWNER);

    await expect.element(page.getByText('Tap one to hang it')).toBeVisible();
    await expect
      .element(page.getByText('Your ornaments: tap one to hang it here'))
      .not.toBeInTheDocument();
  });

  test('a visitor with nothing to hang gets the starter prompt without the heading', async () => {
    await renderAs(VISITOR, { ...visitorsOwn, starterCosmeticId: null, ornaments: [] });

    await expect
      .element(page.getByText('Claim a starter ornament to hang one here.'))
      .toBeVisible();
    await expect
      .element(page.getByText('Your ornaments: tap one to hang it here'))
      .not.toBeInTheDocument();
  });
});
