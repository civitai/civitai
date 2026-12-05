import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { TreeFarmCheerBoard } from '~/components/Events/TreeFarm/TreeFarmCheerBoard';
import type { RouterOutput } from '~/types/router';

type Roster = RouterOutput['treeFarm']['getRoster'];

const VIEWER = { id: 7, username: 'me_farmer' };
const player = (userId: number, username: string, rank: number) =>
  ({
    rank,
    userId,
    user: {
      id: userId,
      username,
      image: null,
      deletedAt: null,
      profilePicture: null,
      cosmetics: [],
    },
    showcase: null,
    owned: 10 - rank,
    ornaments: 20 - rank,
    trees: 3,
    shelf: [],
  } as unknown as Roster['items'][number]);

// The roster as the edge cache can still serve it just after the viewer opts out: still listing them.
const roster: Roster = {
  updatedAt: new Date('2026-12-09T16:00:00Z'),
  total: 2,
  nextCursor: null,
  items: [player(VIEWER.id, VIEWER.username, 1), player(8, 'snowmaker', 2)],
};

let wire: ReturnType<typeof installTrpcWire> | undefined;
let mounted: { unmount: () => void } | undefined;
afterEach(() => {
  mounted?.unmount();
  wire?.restore();
  mounted = wire = undefined;
});

async function renderBoard(initial: boolean) {
  let optedIn = initial;
  wire = installTrpcWire({
    'treeFarm.getRoster': () => roster,
    'treeFarm.getMyRosterOptIn': () => ({ optedIn }),
    'treeFarm.setRosterOptIn': (input) => {
      optedIn = (input as { optIn: boolean }).optIn;
      return { optedIn };
    },
  });
  mounted = await renderWithTrpcWire(<TreeFarmCheerBoard />, { viewer: VIEWER, flags: {} });
}

describe('the Cheer Board', () => {
  // Opting out is promised immediate, but the roster is edge-cached: the viewer's own setting,
  // read uncached, must hide their own card while the cached roster still lists them.
  test('hides your own card while opted out; opting in saves it and brings the card back', async () => {
    await renderBoard(false);
    await expect.element(page.getByText('snowmaker')).toBeVisible();
    await expect.element(page.getByText(VIEWER.username)).not.toBeInTheDocument();

    await page.getByRole('switch', { name: 'Show me on the Cheer Board' }).click();
    await expect.element(page.getByText("You'll appear shortly", { exact: false })).toBeVisible();
    await expect.element(page.getByText(VIEWER.username)).toBeVisible();
    expect(
      wire?.callsTo('treeFarm.setRosterOptIn').map((c) => (c.input as { optIn: boolean }).optIn)
    ).toEqual([true]);
  });
});
