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
  // The competitive part is optional: the board stays hidden, and is not even fetched, until the
  // viewer opts in themselves.
  test('stays hidden until you opt in, shows everyone, and hides again when you opt out', async () => {
    await renderBoard(false);
    await expect.element(page.getByTestId('cheer-locked')).toBeVisible();
    expect(page.getByText('snowmaker').all()).toHaveLength(0);
    expect(wire?.callsTo('treeFarm.getRoster')).toHaveLength(0);

    await page.getByRole('switch', { name: 'Show me on the Cheer Board' }).click();
    await expect.element(page.getByText('snowmaker')).toBeVisible();
    await expect.element(page.getByText(VIEWER.username)).toBeVisible();
    await expect.element(page.getByText('2 players', { exact: true })).toBeVisible();
    expect(
      wire?.callsTo('treeFarm.setRosterOptIn').map((c) => (c.input as { optIn: boolean }).optIn)
    ).toEqual([true]);

    await page.getByRole('switch', { name: 'Show me on the Cheer Board' }).click();
    await expect.element(page.getByTestId('cheer-locked')).toBeVisible();
    expect(page.getByText('snowmaker').all()).toHaveLength(0);
  });

  // Each page is an offset into a board that can rebuild between fetches, so a player can come
  // back on the next page. They must show once, not as two cards.
  test('shows a player once when the next page repeats them', async () => {
    wire = installTrpcWire({
      'treeFarm.getRoster': (input) =>
        (input as { cursor?: number }).cursor
          ? {
              ...roster,
              total: 3,
              nextCursor: null,
              items: [player(8, 'snowmaker', 2), player(9, 'tinselbot', 3)],
            }
          : { ...roster, total: 3, nextCursor: 2 },
      'treeFarm.getMyRosterOptIn': () => ({ optedIn: true }),
    });
    mounted = await renderWithTrpcWire(<TreeFarmCheerBoard />, { viewer: VIEWER, flags: {} });
    await expect.element(page.getByText('snowmaker')).toBeVisible();
    window.scrollTo(0, document.body.scrollHeight); // brings the next-page loader into view
    await expect.element(page.getByText('tinselbot')).toBeVisible();
    expect(page.getByText('snowmaker').all()).toHaveLength(1);
  });

  // A failed opt-in read on the server serves empty pages that still carry a next cursor; paging on
  // would fetch up to the cursor cap from every open tab.
  test('stops paging at an empty page', async () => {
    wire = installTrpcWire({
      'treeFarm.getRoster': () => ({ ...roster, total: 50, nextCursor: 24, items: [] }),
      'treeFarm.getMyRosterOptIn': () => ({ optedIn: true }),
    });
    mounted = await renderWithTrpcWire(<TreeFarmCheerBoard />, { viewer: VIEWER, flags: {} });
    await expect.element(page.getByText('50 players', { exact: true })).toBeVisible();
    // No next page, so no loader to scroll into view.
    expect(document.querySelector('.mantine-Loader-root')).toBeNull();
    expect(wire?.callsTo('treeFarm.getRoster')).toHaveLength(1);
  });
});
