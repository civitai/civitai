import { QueryClient } from '@tanstack/react-query';
import { getQueryKey } from '@trpc/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addShippedFromLine,
  applyHungPush,
  applyHungPushes,
  applyLinePush,
  applyHungToLine,
  applyShippedCount,
  dropPushedShipped,
  getPushedShippedTrees,
  pushedShippedToShow,
  refreshAfterLinePush,
  refreshShippedList,
} from '~/components/Events/TreeFarm/tree-farm-live';
import { trpc } from '~/utils/trpc';
import type { PlacedSticker, StickerPlacementBundle } from '~/components/Sticker/placement.util';
import { addPlacementToBundle } from '~/components/Sticker/placement.util';
import type { TreeFarmHungPush } from '~/shared/utils/tree-farm-live';

const placement: PlacedSticker = {
  id: 100,
  imageId: 10,
  placerId: 7,
  ownerId: 2,
  status: 'approved',
  amount: 0,
  free: true,
  placedAt: '2026-12-10T00:00:00.000Z',
  data: { cosmeticId: 3, x: 0.5, y: 0.5, scale: 0.1, rotation: 0, flip: false, opacity: 1 },
  isPending: false,
  hasComment: false,
};

const push = (over: Partial<TreeFarmHungPush> = {}): TreeFarmHungPush => ({
  event: 'treefarm2026',
  treeId: 1,
  ornaments: 5,
  full: false,
  shipsAt: null,
  placement,
  ...over,
});

const line = () => ({
  treesShipped: 0,
  trees: [
    { treeId: 1, ornaments: 4, status: 'line' as const, shipsAt: null },
    { treeId: 2, ornaments: 9, status: 'line' as const, shipsAt: null },
  ],
});

describe('applyHungToLine', () => {
  it('moves the hung tree only, and leaves a tree that is not full on the line', () => {
    const current = line();
    const next = applyHungToLine(current, push());
    expect(next?.trees.map((t) => t.ornaments)).toEqual([5, 9]);
    expect(next?.trees[0]).toMatchObject({ status: 'line', shipsAt: null });
    expect(next?.trees[1]).toBe(current.trees[1]);
  });

  it('marks a filled tree full with its ship time', () => {
    const next = applyHungToLine(
      line(),
      push({ ornaments: 20, full: true, shipsAt: '2026-12-10T00:00:30.000Z' })
    );
    expect(next?.trees[0]).toMatchObject({
      ornaments: 20,
      status: 'full',
      shipsAt: new Date('2026-12-10T00:00:30.000Z'),
    });
  });

  it('never lowers a count a fresher read has, nor touches a tree the line does not show', () => {
    const current = line();
    expect(applyHungToLine(current, push({ ornaments: 3 }))).toBe(current);
    expect(applyHungToLine(current, push({ treeId: 99 }))).toBe(current);
  });
});

describe('addPlacementToBundle', () => {
  const bundle = (): StickerPlacementBundle => ({ placements: [], counts: {} });

  it('adds and counts a placement on an image the entry covers', () => {
    expect(addPlacementToBundle(bundle(), [10, 11], placement)).toEqual({
      placements: [placement],
      counts: { 10: 1 },
    });
  });

  it('leaves an entry for other images, or one that already holds it, unwritten', () => {
    expect(addPlacementToBundle(bundle(), [11], placement)).toBeUndefined();
    const once = addPlacementToBundle(bundle(), [10], placement);
    expect(addPlacementToBundle(once, [10], placement)).toBeUndefined();
  });
});

describe('applyHungPush', () => {
  const withLine = () => {
    const client = new QueryClient();
    client.setQueryData(
      [...getQueryKey(trpc.treeFarm.getLine), { input: {}, type: 'query' }],
      line()
    );
    return client;
  };

  // Two tabs, one player: only the tab that hung the ornament ran the mutation,
  // so the other one hears its own hang only through the signal.
  it('refreshes the viewer’s ornaments on their own hang, not on anyone else’s', () => {
    const refreshMine = vi.fn();
    const client = withLine();
    applyHungPush(client, push({ placement: { ...placement, placerId: 8 } }), {
      viewerId: 7,
      refreshMine,
    });
    expect(refreshMine).not.toHaveBeenCalled();
    applyHungPush(client, push(), { viewerId: 7, refreshMine });
    expect(refreshMine).toHaveBeenCalledTimes(1);
  });

  it('applies the hang to the cached line', () => {
    const client = withLine();
    expect(
      applyHungPush(client, push(), { viewerId: undefined, refreshMine: () => undefined })
    ).not.toBeNull();
    const [[, cached]] = client.getQueriesData<ReturnType<typeof line>>({
      queryKey: getQueryKey(trpc.treeFarm.getLine),
    });
    expect(cached?.trees[0].ornaments).toBe(5);
  });

  it('adds the placement to a cached tree placements query, so the ornament draws', () => {
    const client = withLine();
    const key = [
      ...getQueryKey(trpc.placement.getStickerPlacementsAndCounts),
      { input: { imageIds: [10] }, type: 'query' },
    ];
    client.setQueryData<StickerPlacementBundle>(key, { placements: [], counts: {} });
    applyHungPush(client, push(), { viewerId: undefined, refreshMine: () => undefined });
    expect(client.getQueryData<StickerPlacementBundle>(key)).toEqual({
      placements: [placement],
      counts: { 10: 1 },
    });
  });

  it('drops a hang on a tree no cached line shows, and writes nothing', () => {
    const client = withLine();
    const key = [
      ...getQueryKey(trpc.placement.getStickerPlacementsAndCounts),
      { input: { imageIds: [10] }, type: 'query' },
    ];
    client.setQueryData<StickerPlacementBundle>(key, { placements: [], counts: {} });
    expect(
      applyHungPush(client, push({ treeId: 99 }), {
        viewerId: undefined,
        refreshMine: () => undefined,
      })
    ).toBeNull();
    expect(client.getQueryData<StickerPlacementBundle>(key)?.placements).toEqual([]);
  });
});

describe('applyHungPushes', () => {
  const placementsKey = [
    ...getQueryKey(trpc.placement.getStickerPlacementsAndCounts),
    { input: { imageIds: [10, 20] }, type: 'query' },
  ];
  const withLine = () => {
    const client = new QueryClient();
    client.setQueryData(
      [...getQueryKey(trpc.treeFarm.getLine), { input: {}, type: 'query' }],
      line()
    );
    client.setQueryData<StickerPlacementBundle>(placementsKey, { placements: [], counts: {} });
    return client;
  };
  const other = { ...placement, id: 101, imageId: 20 };
  // Through JSON, as signals delivers it.
  const batch = (hangs: TreeFarmHungPush[], event = 'treefarm2026') =>
    JSON.parse(JSON.stringify({ event, hangs }));

  it('applies every hang in a batch, each ornament drawn on its tree', () => {
    const client = withLine();
    const refreshMine = vi.fn();
    const applied = applyHungPushes(
      client,
      batch([push(), push({ treeId: 2, ornaments: 10, placement: other })]),
      { viewerId: 7, refreshMine }
    );
    expect(applied.map((p) => p.placement.id)).toEqual([100, 101]);
    expect(
      client.getQueryData<StickerPlacementBundle>(placementsKey)?.placements.map((p) => p.id)
    ).toEqual([100, 101]);
    // Both hangs are the viewer's own: one refresh for the push, not one per hang.
    expect(refreshMine).toHaveBeenCalledTimes(1);
  });

  it('still applies the single shape a one-hang window sends', () => {
    const client = withLine();
    const applied = applyHungPushes(client, JSON.parse(JSON.stringify(push())), {
      viewerId: undefined,
      refreshMine: () => undefined,
    });
    expect(applied.map((p) => p.placement.id)).toEqual([100]);
  });

  it("applies nothing from another event's batch, and skips a malformed hang", () => {
    const client = withLine();
    const opts = { viewerId: undefined, refreshMine: () => undefined };
    expect(applyHungPushes(client, batch([push()], 'birthday2026'), opts)).toEqual([]);
    const malformed = { ...push(), placement: { ...placement, status: 'pending' } };
    expect(
      applyHungPushes(client, batch([malformed as TreeFarmHungPush, push()]), opts).length
    ).toBe(1);
  });
});

describe('refreshAfterLinePush', () => {
  // Keys as the hooks write them: the shipped list is the image feed over its collection.
  const feed = (collectionId: number) => [
    ...getQueryKey(trpc.image.getInfinite),
    { input: { collectionId, limit: 24, sort: 'Newest', browsingLevel: 1 }, type: 'infinite' },
  ];
  const shippedKey = [...getQueryKey(trpc.treeFarm.getShipped), { type: 'query' }];
  const lineKey = [
    ...getQueryKey(trpc.treeFarm.getLine),
    { input: { browsingLevel: 1 }, type: 'query' },
  ];
  const stale = (client: QueryClient, key: unknown[]) =>
    client.getQueryState(key)?.isInvalidated ?? 'not cached';

  it('re-reads the line, and leaves the shipped list to its own re-read', () => {
    const client = new QueryClient();
    client.setQueryData(lineKey, line());
    client.setQueryData(shippedKey, { collectionId: 5 });
    client.setQueryData(feed(5), { pages: [], pageParams: [] });
    refreshAfterLinePush(client, { rungOpened: false, shipped: [] });
    expect([stale(client, lineKey), stale(client, feed(5))]).toEqual([true, false]);
  });

  // Every live viewer gets each ship: the goal is re-read only when its rungs changed.
  it.each([
    [true, [true, true]],
    [false, [false, false]],
  ])('re-reads the goal and the viewer’s milestones only on a rung (%s)', (rungOpened, want) => {
    const client = new QueryClient();
    const goalKey = [...getQueryKey(trpc.treeFarm.getGoal), { type: 'query' }];
    const milestonesKey = [...getQueryKey(trpc.treeFarm.getMyMilestones), { type: 'query' }];
    client.setQueryData(goalKey, { treesShipped: 0 });
    client.setQueryData(milestonesKey, []);
    refreshAfterLinePush(client, { rungOpened, shipped: [] });
    expect([stale(client, goalKey), stale(client, milestonesKey)]).toEqual(want);
  });

  // A full profile tree sat at "Shipping 0:00" until a reload: the ship push never re-read it.
  it.each([
    [[9], true],
    [null, true],
    [[3], false],
  ])('re-reads a profile tree the push shipped (shipped %j)', (shipped, want) => {
    const client = new QueryClient();
    const profileKey = [
      ...getQueryKey(trpc.treeFarm.getProfileTree),
      { input: { userId: 2, browsingLevel: 1 }, type: 'query' },
    ];
    client.setQueryData(profileKey, { tree: { treeId: 9, status: 'full' } });
    refreshAfterLinePush(client, { rungOpened: false, shipped });
    expect(stale(client, profileKey)).toBe(want);
  });
});

describe('the shipped list after a ship push', () => {
  const feed = (collectionId: number) => [
    ...getQueryKey(trpc.image.getInfinite),
    { input: { collectionId, limit: 24, sort: 'Newest', browsingLevel: 1 }, type: 'infinite' },
  ];
  const shippedKey = [...getQueryKey(trpc.treeFarm.getShipped), { type: 'query' }];
  const lineKey = (browsingLevel: number) => [
    ...getQueryKey(trpc.treeFarm.getLine),
    { input: { browsingLevel }, type: 'query' },
  ];
  const stale = (client: QueryClient, key: unknown[]) =>
    client.getQueryState(key)?.isInvalidated ?? 'not cached';
  const tree = (treeId: number, image: unknown) => ({
    treeId,
    number: treeId + 100,
    ornaments: 30,
    status: 'full' as const,
    shipsAt: null,
    image,
  });
  const shown = (id: number) => ({
    viewable: true,
    withinViewerLevel: true,
    id,
    url: `u${id}`,
    nsfwLevel: 1,
  });

  // The pushed trees are module state: every case starts and ends empty.
  beforeEach(() => dropPushedShipped(getPushedShippedTrees().map((t) => t.id)));

  // A line read at a level the viewer has since left stays cached, masked for that old level.
  it('adds a shipped tree from the line at the viewer’s level now, and skips one they may not see', () => {
    const client = new QueryClient();
    client.setQueryData(lineKey(1), {
      trees: [
        tree(1, shown(10)),
        tree(2, { ...shown(20), withinViewerLevel: false }),
        tree(3, { viewable: false, id: 30 }),
      ],
    });
    client.setQueryData(lineKey(31), {
      trees: [tree(1, shown(10)), tree(2, shown(20)), tree(3, shown(30))],
    });
    expect(addShippedFromLine(client, [1, 2, 3], 1)).toBe(true);
    expect(getPushedShippedTrees()).toEqual([{ id: 10, url: 'u10', number: 101, nsfwLevel: 1 }]);
  });

  it('says so when a shipped tree is not on the cached line, so the list is re-read at once', () => {
    const client = new QueryClient();
    client.setQueryData(lineKey(1), { trees: [tree(1, shown(10))] });
    expect(addShippedFromLine(client, [1, 3], 1)).toBe(false);
    expect(getPushedShippedTrees().map((t) => t.id)).toEqual([10]);
  });

  it('re-reads the list, then forgets the pushed trees it now holds', async () => {
    const client = new QueryClient();
    client.setQueryData(lineKey(1), { trees: [tree(1, shown(10))] });
    client.setQueryData(shippedKey, { collectionId: 5 });
    client.setQueryData(feed(5), { pages: [], pageParams: [] });
    client.setQueryData(feed(6), { pages: [], pageParams: [] });
    addShippedFromLine(client, [1], 1);
    await refreshShippedList(client);
    expect([stale(client, feed(5)), stale(client, feed(6))]).toEqual([true, false]);
    expect(getPushedShippedTrees()).toEqual([]);
  });

  it('re-reads the collection id before the first ship has made one', async () => {
    const client = new QueryClient();
    client.setQueryData(lineKey(1), { trees: [tree(1, shown(10))] });
    client.setQueryData(shippedKey, { collectionId: null });
    addShippedFromLine(client, [1], 1);
    await refreshShippedList(client);
    expect(stale(client, shippedKey)).toBe(true);
    expect(getPushedShippedTrees()).toEqual([]);
  });
});

describe('pushedShippedToShow', () => {
  const pushed = [
    { id: 10, url: 'u10', number: 1, nsfwLevel: 1 },
    { id: 20, url: 'u20', number: 2, nsfwLevel: 4 },
    { id: 30, url: 'u30', number: 3, nsfwLevel: 1 },
    { id: 40, url: 'u40', number: 4, nsfwLevel: 1 },
  ];
  // Each is a gate the feed applies and the push skipped: the level the viewer has lowered to since,
  // an image they hid, and a tree the feed already shows.
  it('draws only the pushed trees within the viewer’s level now, not hidden and not in the feed', () => {
    const show = pushedShippedToShow(pushed, {
      images: [{ id: 40 }],
      hiddenImages: new Map([[30, true]]),
      browsingLevel: 1,
    });
    expect(show).toEqual([{ id: 10, url: 'u10', number: 1 }]);
  });
});

describe('applyLinePush', () => {
  const lineKey = [
    ...getQueryKey(trpc.treeFarm.getLine),
    { input: { browsingLevel: 1 }, type: 'query' },
  ];
  const shippedKey = [...getQueryKey(trpc.treeFarm.getShipped), { type: 'query' }];
  const feed = [
    ...getQueryKey(trpc.image.getInfinite),
    { input: { collectionId: 5, limit: 24, sort: 'Newest', browsingLevel: 1 }, type: 'infinite' },
  ];
  const image = { viewable: true, withinViewerLevel: true, id: 10, url: 'u10', nsfwLevel: 1 };
  const setup = () => {
    const client = new QueryClient();
    client.setQueryData(lineKey, {
      treesShipped: 0,
      trees: [{ treeId: 1, number: 1, ornaments: 30, status: 'full', shipsAt: null, image }],
    });
    client.setQueryData(shippedKey, { collectionId: 5 });
    client.setQueryData(feed, { pages: [], pageParams: [] });
    return client;
  };
  const feedStale = (client: QueryClient) => client.getQueryState(feed)?.isInvalidated;
  const send = (client: QueryClient, shipped: number[] | null) =>
    applyLinePush(
      client,
      { event: 'treefarm2026', treesShipped: 1, rungOpened: false, shipped },
      1
    );

  beforeEach(() => {
    vi.useFakeTimers();
    // Mid-window: line re-read at 1.5 s, an uncovered list re-read at 1.5 s, a covered one at 15 s.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    dropPushedShipped(getPushedShippedTrees().map((t) => t.id));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('never re-reads the shipped list on a stage or a rung', () => {
    const client = setup();
    send(client, []);
    vi.advanceTimersByTime(30_000);
    expect([client.getQueryState(lineKey)?.isInvalidated, feedStale(client)]).toEqual([
      true,
      false,
    ]);
  });

  it('re-reads the list only as a late backstop when the push’s trees came from the line', () => {
    const client = setup();
    send(client, [1]);
    vi.advanceTimersByTime(5_000);
    expect(feedStale(client)).toBe(false);
    vi.advanceTimersByTime(15_000);
    expect(feedStale(client)).toBe(true);
  });

  it('re-reads the list at once when a tree is not on the cached line, or the push names none', () => {
    for (const shipped of [[1, 2], null]) {
      const client = setup();
      send(client, shipped);
      vi.advanceTimersByTime(5_000);
      expect(feedStale(client)).toBe(true);
    }
  });
});

describe('applyShippedCount', () => {
  const lineKey = (browsingLevel: number) => [
    ...getQueryKey(trpc.treeFarm.getLine),
    { input: { browsingLevel }, type: 'query' },
  ];
  const count = (client: QueryClient, key: unknown[]) =>
    client.getQueryData<{ treesShipped: number }>(key)?.treesShipped;

  it('puts the pushed count on every cached line', () => {
    const client = new QueryClient();
    client.setQueryData(lineKey(1), { ...line(), treesShipped: 40 });
    client.setQueryData(lineKey(31), { ...line(), treesShipped: 40 });
    applyShippedCount(client, 41);
    expect([count(client, lineKey(1)), count(client, lineKey(31))]).toEqual([41, 41]);
  });

  // Pushes can arrive out of order, and a re-read can land before an older push.
  it('never lowers a count a fresher read has', () => {
    const client = new QueryClient();
    client.setQueryData(lineKey(1), { ...line(), treesShipped: 45 });
    applyShippedCount(client, 41);
    expect(count(client, lineKey(1))).toBe(45);
  });
});
