import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { TreeFarmPrivateTreesSection } from '~/components/Events/TreeFarm/TreeFarmPrivateTreesSection';
import type { RouterOutput } from '~/types/router';

type MyPrivate = RouterOutput['treeFarm']['getMyPrivate'];

const VIEWER = { id: 7, username: 'me_farmer' };
const username = (id: number) => `member_${id}`;

const privateTree = (memberIds: number[]) =>
  [
    {
      sponsorId: VIEWER.id,
      inviteCode: null,
      memberIds,
      memberCap: 10,
      tree: {
        treeId: 1,
        slot: 0,
        number: 0,
        imageId: 11,
        postId: 12,
        ornaments: 0,
        status: 'line',
        shipsAt: null,
        image: { id: 11, url: 'tree', width: 512, height: 768, nsfwLevel: 1, type: 'image' },
      },
    },
  ] as unknown as MyPrivate;

let wire: ReturnType<typeof installTrpcWire> | undefined;
let mounted: { unmount: () => void } | undefined;
afterEach(() => {
  mounted?.unmount();
  wire?.restore();
  mounted = wire = undefined;
});

async function renderCard(memberIds: number[]) {
  wire = installTrpcWire({
    'treeFarm.getMyPrivate': () => privateTree(memberIds),
    'treeFarm.getPrivatePlantPrice': () => ({ price: 0 }),
    'user.getById': (input) => {
      const { id } = input as { id: number };
      return { id, username: username(id), image: null, deletedAt: null, profilePicture: null };
    },
  });
  mounted = await renderWithTrpcWire(<TreeFarmPrivateTreesSection />, {
    viewer: VIEWER,
    flags: {},
  });
}

describe('the private tree card members row', () => {
  // A tester report: past 4 members the rest were only a "+N" count, so nobody could see who had
  // joined.
  test('+N opens a list of every member, each linking to their profile', async () => {
    const ids = [7, 21, 22, 23, 24, 25];
    await renderCard(ids);
    const more = page.getByRole('button', { name: 'Show all 6 members' });
    await expect.element(more).toHaveTextContent('+2');

    await more.click();
    const list = page.getByTestId('tree-farm-members');
    for (const id of ids)
      await expect
        .element(list.getByRole('link', { name: username(id) }))
        .toHaveAttribute('href', `/user/${username(id)}`);
  });

  test('4 or fewer members show their avatars and no +N', async () => {
    await renderCard([7, 21, 22, 23]);
    await expect.element(page.getByText('Members · 4 / 10')).toBeVisible();
    expect(page.getByRole('button', { name: /Show all/ }).all()).toHaveLength(0);
  });
});
