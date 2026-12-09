import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { TreeFarmCelebrationBoard } from '~/components/Events/TreeFarm/TreeFarmCelebrationBoard';
import {
  TreeFarmCheerBoard,
  TreeFarmFullBoards,
  TreeFarmLeaderboardPreview,
} from '~/components/Events/TreeFarm/TreeFarmLeaderboardPreview';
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
  localStorage.clear();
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

describe('the Celebration board', () => {
  // A product decision for the Tree Farm launch (civitai/civitai#11740), not a default: the
  // competitive part is optional. Change it only with the event owner's say-so. The board stays
  // hidden, and is not even fetched, until the viewer opts in themselves.
  // Also a product decision (civitai/civitai#11912): no opt-out on this page; opting out is on the
  // event page only. The no-switch assertion after opt-in guards it: change both together.
  test('is only the opt-in card until you opt in, then the picker and everyone, with no opt-out', async () => {
    await renderBoard(false);
    await expect.element(page.getByText('Want a spot on the celebration board?')).toBeVisible();
    expect(page.getByText('snowmaker').all()).toHaveLength(0);
    expect(page.getByTestId('showcase-hat-button').all()).toHaveLength(0);
    expect(wire?.callsTo('treeFarm.getRoster')).toHaveLength(0);
    expect(page.getByRole('heading', { level: 1 }).all()).toHaveLength(1);

    await page.getByRole('switch', { name: 'Show me the celebration board' }).click();
    await expect.element(page.getByText('snowmaker')).toBeVisible();
    await expect.element(page.getByText(VIEWER.username)).toBeVisible();
    await expect.element(page.getByText('2 players', { exact: true })).toBeVisible();
    await expect.element(page.getByTestId('showcase-hat-button')).toBeVisible();
    expect(
      wire?.callsTo('treeFarm.setRosterOptIn').map((c) => (c.input as { optIn: boolean }).optIn)
    ).toEqual([true]);
    expect(page.getByRole('switch').all()).toHaveLength(0);
    expect(page.getByRole('heading', { level: 1 }).all()).toHaveLength(1);
  });

  // Every card, not only the first, carries the large showcase ornament.
  const showcased = () =>
    [
      VIEWER,
      { id: 8, username: 'snowmaker' },
      { id: 9, username: 'tinselbot' },
      { id: 10, username: 'garland' },
    ].map((u, i) => ({
      ...player(u.id, u.username, i + 1),
      showcase: { cosmeticId: u.id, url: `ornament-${u.id}` },
    })) as Roster['items'];
  const installShowcased = () => {
    const items = showcased();
    wire = installTrpcWire({
      'treeFarm.getRoster': () => ({ ...roster, total: items.length, items }),
      'treeFarm.getMyRosterOptIn': () => ({ optedIn: true }),
    });
  };

  test('every card shows its showcase ornament', async () => {
    installShowcased();
    mounted = await renderWithTrpcWire(<TreeFarmCheerBoard />, { viewer: VIEWER, flags: {} });
    await expect.element(page.getByText('garland')).toBeVisible();
    const cards = page.getByTestId('cheer-card').all();
    expect(cards).toHaveLength(4);
    for (const card of cards)
      expect(card.element().querySelector('[data-testid="cheer-showcase"] img')).not.toBeNull();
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
    // The test browser has no Tailwind, so the next-page loader starts below the fold.
    window.scrollTo(0, document.body.scrollHeight);
    await expect.element(page.getByText('tinselbot')).toBeVisible();
    expect(page.getByText('snowmaker').all()).toHaveLength(1);
  });

  test('shows the opt-in card and an enabled switch when the opt-in status cannot be read', async () => {
    // getMyRosterOptIn is left unscripted, so the wire answers it with a 500.
    wire = installTrpcWire({ 'treeFarm.getRoster': () => roster });
    mounted = await renderWithTrpcWire(<TreeFarmCheerBoard />, { viewer: VIEWER, flags: {} });
    await expect.element(page.getByText('Want a spot on the celebration board?')).toBeVisible();
    await expect
      .element(page.getByRole('switch', { name: 'Show me the celebration board' }))
      .toBeEnabled();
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
    expect(document.querySelector('.mantine-Loader-root')).toBeNull();
    expect(wire?.callsTo('treeFarm.getRoster')).toHaveLength(1);
  });
});

describe('the event page celebration board', () => {
  // Same decision as the Celebration board: no names or ranks until the viewer opts in.
  test('is only an invitation until you opt in, then shows the board', async () => {
    let optedIn = false;
    wire = installTrpcWire({
      'treeFarm.getRoster': () => roster,
      'treeFarm.getMyRosterOptIn': () => ({ optedIn }),
      'treeFarm.setRosterOptIn': (input) => {
        optedIn = (input as { optIn: boolean }).optIn;
        return { optedIn };
      },
    });
    mounted = await renderWithTrpcWire(<TreeFarmLeaderboardPreview signedIn />, {
      viewer: VIEWER,
      flags: {},
    });
    await expect.element(page.getByText('Want a spot on the celebration board?')).toBeVisible();
    expect(wire?.callsTo('treeFarm.getRoster')).toHaveLength(0);

    await page.getByRole('switch', { name: 'Show me the celebration board' }).click();
    await expect.element(page.getByText('snowmaker')).toBeVisible();
    await expect.element(page.getByRole('link', { name: 'See everyone' })).toBeVisible();
    expect(page.getByRole('link', { name: 'View all' }).all()).toHaveLength(0);
    await expect.element(page.getByTestId('showcase-hat-button')).toBeVisible();
    expect(page.getByText("You're in.", { exact: true }).all()).toHaveLength(0);

    await page.getByRole('switch', { name: 'Show me the celebration board' }).click();
    await expect.element(page.getByText('Want a spot on the celebration board?')).toBeVisible();
    expect(optedIn).toBe(false);
    expect(page.getByText('snowmaker').all()).toHaveLength(0);
    expect(page.getByRole('link', { name: 'See everyone' }).all()).toHaveLength(0);
    expect(page.getByTestId('showcase-hat-button').all()).toHaveLength(0);
  });

  // The boards' content depends on the viewer's opt-in, so a board already on screen must refetch
  // when the switch flips.
  test('refetches the boards when the switch flips', async () => {
    let optedIn = false;
    wire = installTrpcWire({
      'treeFarm.getRoster': () => roster,
      'treeFarm.getMyRosterOptIn': () => ({ optedIn }),
      'treeFarm.setRosterOptIn': (input) => {
        optedIn = (input as { optIn: boolean }).optIn;
        return { optedIn };
      },
      'treeFarm.getLeaderboard': () => ({ rows: [], updatedAt: null }),
      'treeFarm.getMyRanks': () => ({
        ornaments: { rank: null, count: 0 },
        trees: { rank: null, count: 0 },
      }),
    });
    mounted = await renderWithTrpcWire(
      <>
        <TreeFarmLeaderboardPreview signedIn />
        <TreeFarmCelebrationBoard board="ornaments" limit={10} signedIn />
      </>,
      { viewer: VIEWER, flags: {} }
    );
    await expect.element(page.getByText('Want a spot on the celebration board?')).toBeVisible();
    await expect.poll(() => wire?.callsTo('treeFarm.getMyRanks').length).toBe(1);
    await expect.poll(() => wire?.callsTo('treeFarm.getLeaderboard').length).toBe(1);

    await page.getByRole('switch', { name: 'Show me the celebration board' }).click();
    await expect.element(page.getByText('snowmaker')).toBeVisible();
    await expect.poll(() => wire?.callsTo('treeFarm.getLeaderboard').length).toBe(2);
    await expect.poll(() => wire?.callsTo('treeFarm.getMyRanks').length).toBe(2);
  });

  test('signed out: a sign-in invitation, with no roster or opt-in fetch', async () => {
    wire = installTrpcWire({
      'treeFarm.getRoster': () => roster,
      'treeFarm.getMyRosterOptIn': () => ({ optedIn: true }),
    });
    mounted = await renderWithTrpcWire(<TreeFarmLeaderboardPreview signedIn={false} />, {
      viewer: VIEWER,
      flags: {},
    });
    await expect.element(page.getByRole('link', { name: 'Sign in to join' })).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(wire?.callsTo('treeFarm.getMyRosterOptIn')).toHaveLength(0);
    expect(wire?.callsTo('treeFarm.getRoster')).toHaveLength(0);
    expect(page.getByText('snowmaker').all()).toHaveLength(0);
  });

  test('falls back to the invitation when the opt-in status cannot be read', async () => {
    // getMyRosterOptIn is left unscripted, so the wire answers it with a 500.
    wire = installTrpcWire({ 'treeFarm.getRoster': () => roster });
    mounted = await renderWithTrpcWire(<TreeFarmLeaderboardPreview signedIn />, {
      viewer: VIEWER,
      flags: {},
    });
    await expect.element(page.getByText('Want a spot on the celebration board?')).toBeVisible();
    await expect
      .element(page.getByRole('switch', { name: 'Show me the celebration board' }))
      .toBeEnabled();
  });
});

describe('the celebration board page', () => {
  // A product decision for the Tree Farm launch: the board is not shown until the viewer opts in.
  // The server returns no rows to them (civitai/civitai#11748), so an ungated board would claim
  // "No trees shipped yet".
  test('shows the invitation, not an empty board, until you opt in', async () => {
    let optedIn = false;
    wire = installTrpcWire({
      'treeFarm.getMyRosterOptIn': () => ({ optedIn }),
      'treeFarm.setRosterOptIn': (input) => {
        optedIn = (input as { optIn: boolean }).optIn;
        return { optedIn };
      },
      'treeFarm.getLeaderboard': () => ({ rows: [], updatedAt: null }),
      'treeFarm.getMyRanks': () => ({
        ornaments: { rank: null, count: 0 },
        trees: { rank: null, count: 0 },
      }),
      'treeFarm.getRoster': () => roster,
    });
    mounted = await renderWithTrpcWire(<TreeFarmFullBoards signedIn limit={100} />, {
      viewer: VIEWER,
      flags: {},
    });
    await expect.element(page.getByText('Want a spot on the celebration board?')).toBeVisible();
    expect(page.getByText('No trees shipped yet', { exact: false }).all()).toHaveLength(0);
    expect(wire?.callsTo('treeFarm.getLeaderboard')).toHaveLength(0);

    await page.getByRole('switch', { name: 'Show me the celebration board' }).click();
    await page.getByText('Trees helped ship').click();
    await expect.element(page.getByText('No trees shipped yet', { exact: false })).toBeVisible();
  });

  test('signed out: the sign-in invitation, with no board fetch', async () => {
    wire = installTrpcWire({ 'treeFarm.getLeaderboard': () => ({ rows: [], updatedAt: null }) });
    mounted = await renderWithTrpcWire(<TreeFarmFullBoards signedIn={false} limit={100} />, {
      viewer: VIEWER,
      flags: {},
    });
    await expect.element(page.getByRole('link', { name: 'Sign in to join' })).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(wire?.callsTo('treeFarm.getLeaderboard')).toHaveLength(0);
  });
});

describe('the event page celebration list', () => {
  test('every row shows its showcase ornament, and the banner tabs re-sort the list', async () => {
    const items = [VIEWER, { id: 8, username: 'snowmaker' }, { id: 9, username: 'garland' }].map(
      (u, i) => ({
        ...player(u.id, u.username, i + 1),
        showcase: { cosmeticId: u.id, url: `ornament-${u.id}` },
      })
    ) as Roster['items'];
    wire = installTrpcWire({
      'treeFarm.getRoster': () => ({ ...roster, total: items.length, items }),
      'treeFarm.getMyRosterOptIn': () => ({ optedIn: true }),
    });
    mounted = await renderWithTrpcWire(<TreeFarmLeaderboardPreview signedIn />, {
      viewer: VIEWER,
      flags: {},
    });
    await expect.element(page.getByText('garland')).toBeVisible();
    const rows = page.getByTestId('cheer-row').all();
    expect(rows).toHaveLength(3);
    for (const row of rows)
      expect(row.element().querySelector('[data-testid="cheer-showcase"] img')).not.toBeNull();

    expect(wire?.callsTo('treeFarm.getRoster')[0]?.input).toEqual(
      expect.objectContaining({ sort: 'trees', limit: 10 })
    );
    await page.getByText('Ornaments owned').click();
    await expect
      .poll(() => wire?.callsTo('treeFarm.getRoster').map((c) => c.input))
      .toContainEqual(expect.objectContaining({ sort: 'owned', limit: 10 }));
    await expect
      .poll(() => localStorage.getItem('tree-farm-2026-celebration-sort'))
      .toBe(JSON.stringify('owned'));
  });

  test('a player with no ornament to show gets tree art, not a blank', async () => {
    const items = [
      { ...player(VIEWER.id, VIEWER.username, 1), showcase: null },
    ] as unknown as Roster['items'];
    wire = installTrpcWire({
      'treeFarm.getRoster': () => ({ ...roster, total: 1, items }),
      'treeFarm.getMyRosterOptIn': () => ({ optedIn: true }),
    });
    mounted = await renderWithTrpcWire(<TreeFarmLeaderboardPreview signedIn />, {
      viewer: VIEWER,
      flags: {},
    });
    await expect.element(page.getByTestId('cheer-showcase-placeholder')).toBeVisible();
  });
});
