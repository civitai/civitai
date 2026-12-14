import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { ScrollArea } from '~/components/ScrollArea/ScrollArea';
import { TreeFarmShippedSection } from '~/components/Events/TreeFarm/TreeFarmShippedSection';
import { constants } from '~/server/common/constants';

const VIEWER = { id: 7, username: 'me_farmer' };
const SPONSOR = { id: 42, username: 'tree_sponsor' };
const OFFICIAL = { id: constants.system.officialUserId, username: 'civitai' };
const LINE_TREE = 101;
const PRIVATE_TREE = 102;

const feedImage = (id: number, user: { id: number; username: string }) => ({
  id,
  url: `tree-${id}`,
  width: 512,
  height: 768,
  nsfwLevel: 1,
  type: 'image',
  user: { ...user, image: null, deletedAt: null, profilePicture: null, cosmetics: [] },
});

let wire: ReturnType<typeof installTrpcWire> | undefined;
let mounted: { unmount: () => void } | undefined;
afterEach(() => {
  mounted?.unmount();
  wire?.restore();
  mounted = wire = undefined;
});

async function renderShipped() {
  wire = installTrpcWire({
    'hiddenPreferences.getHidden': () => ({}),
    'treeFarm.getShipped': () => ({ collectionId: 5 }),
    'image.getInfinite': () => ({
      items: [feedImage(LINE_TREE, OFFICIAL), feedImage(PRIVATE_TREE, SPONSOR)],
      nextCursor: undefined,
    }),
    // A private tree has no stagedAt, so its number is 0, which the card hides.
    'treeFarm.getShippedNumbers': () => ({ [LINE_TREE]: 7, [PRIVATE_TREE]: 0 }),
  });
  mounted = await renderWithTrpcWire(
    <HiddenPreferencesProvider>
      {/* The grid virtualizes against the page's scroll area. */}
      <ScrollArea style={{ height: 900, overflowY: 'auto' }}>
        <TreeFarmShippedSection />
      </ScrollArea>
    </HiddenPreferencesProvider>,
    { viewer: VIEWER, flags: {} }
  );
}

describe('a shipped tree card', () => {
  test("credits a private tree's sponsor, linking to their profile", async () => {
    await renderShipped();
    const credit = page.getByTestId('shipped-tree-sponsor');
    // "by", the avatar's initials (no picture here), then the name.
    await expect.element(credit).toHaveTextContent(new RegExp(`^by.*${SPONSOR.username}$`));
    await expect
      .element(credit.getByRole('link', { name: SPONSOR.username }))
      .toHaveAttribute('href', `/user/${SPONSOR.username}`);
  });

  test('gives a line tree, owned by the official account, its number and no credit', async () => {
    await renderShipped();
    await expect.element(page.getByText('Tree #7')).toBeVisible();
    // Only the private tree's card has one.
    await expect.element(page.getByTestId('shipped-tree-sponsor')).toBeVisible();
    expect(page.getByTestId('shipped-tree-sponsor').all()).toHaveLength(1);
    expect(page.getByText(OFFICIAL.username, { exact: true }).all()).toHaveLength(0);
  });
});
