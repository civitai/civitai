// @vitest-environment happy-dom
import * as React from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HomeBlockShuffleSeedProvider,
  seededShuffle,
  useHomeBlockShuffle,
} from '~/components/HomeBlocks/homeBlockShuffle';

// A home block the server renders (the first block of cards, prefetched) must hydrate: its items
// are shuffled, so the server and the browser must shuffle them the same way. With the page's seed
// they do; without one (the order is random) they do not, which is why the seed exists.

const { act } = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const IDS = Array.from({ length: 12 }, (_, i) => 100 + i);
const ITEMS = IDS.map((id) => ({ id }));
const ids = (items: readonly { id: number }[]) => items.map((item) => item.id);

function Block({ items, salt }: { items: { id: number }[]; salt: number }) {
  const shuffled = useHomeBlockShuffle(items, salt);
  return React.createElement(
    'ol',
    null,
    shuffled.map(({ id }) => React.createElement('li', { key: id }, String(id)))
  );
}

const page = (seed: number | undefined) =>
  React.createElement(
    HomeBlockShuffleSeedProvider,
    { seed },
    React.createElement(Block, { items: ITEMS, salt: 0 })
  );

/** Server-renders the page, then hydrates that HTML in the browser; the hydration errors. */
async function serverThenHydrate(seed: number | undefined) {
  const container = document.createElement('div');
  container.innerHTML = renderToString(page(seed));
  document.body.appendChild(container);
  const errors: unknown[] = [];
  await act(async () => {
    hydrateRoot(container, page(seed), { onRecoverableError: (error) => errors.push(error) });
  });
  return { errors, html: container.innerHTML };
}

/** Renders in the browser only (no server HTML). */
async function clientRender(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(element));
  return { root, container };
}

const listed = (list: Element) =>
  [...list.querySelectorAll('li')].map((li) => Number(li.textContent));

// Page seed 42: the order of a block salted 0 and of one salted 1000 (pinned, not recomputed).
const BLOCK_AT_SALT_0 = [108, 109, 103, 100, 111, 101, 107, 110, 106, 102, 104, 105];
const BLOCK_AT_SALT_1000 = [110, 111, 104, 107, 105, 102, 100, 103, 108, 101, 109, 106];

afterEach(() => {
  document.body.innerHTML = '';
});

describe('home block shuffle', () => {
  it("hydrates a server-rendered block when the page has a seed, in the seed's order", async () => {
    const { errors, html } = await serverThenHydrate(1234567);

    expect(errors).toEqual([]);
    const order = [...html.matchAll(/<li>(\d+)<\/li>/g)].map((m) => Number(m[1]));
    expect([...order].sort()).toEqual(IDS);
    // Shuffled, not left in the fetched order.
    expect(order).not.toEqual(IDS);
  });

  it('does not hydrate without a seed (the random order differs between the two renders)', async () => {
    const { errors } = await serverThenHydrate(undefined);

    expect(errors.length).toBeGreaterThan(0);
  });

  it('gives each seed its own order, and each block of one page its own', () => {
    const orders = new Set(
      Array.from({ length: 8 }, (_, seed) => ids(seededShuffle(ITEMS, seed)).join())
    );
    expect(orders.size).toBe(8);

    // Two blocks of one page (salted by their dedupe order) are not shuffled alike.
    expect(ids(seededShuffle(ITEMS, 42 + 0)).join()).not.toBe(
      ids(seededShuffle(ITEMS, 42 + 1000)).join()
    );
  });

  it('shuffles each block of one page by its own salt', async () => {
    const { container } = await clientRender(
      React.createElement(
        HomeBlockShuffleSeedProvider,
        { seed: 42 },
        React.createElement(Block, { items: ITEMS, salt: 0 }),
        React.createElement(Block, { items: ITEMS, salt: 1000 })
      )
    );

    const [first, second] = [...container.querySelectorAll('ol')].map(listed);
    expect(first).toEqual(BLOCK_AT_SALT_0);
    expect(second).toEqual(BLOCK_AT_SALT_1000);
  });

  it('keeps a seedless block in its order when only its salt changes (it moved)', async () => {
    const seen: { id: number }[][] = [];
    const Probe = ({ salt }: { salt: number }) => {
      seen.push(useHomeBlockShuffle(ITEMS, salt));
      return null;
    };
    const { root } = await clientRender(React.createElement(Probe, { salt: 0 }));
    await act(async () => root.render(React.createElement(Probe, { salt: 1 })));

    expect(seen).toHaveLength(2);
    // The same array: not shuffled again.
    expect(seen[1]).toBe(seen[0]);
  });

  it("keeps the page's first seed when a same-page navigation brings none", async () => {
    const tree = (seed: number | undefined) =>
      React.createElement(
        HomeBlockShuffleSeedProvider,
        { seed },
        React.createElement(Block, { items: ITEMS, salt: 0 })
      );
    const { root, container } = await clientRender(tree(42));
    const before = listed(container.querySelector('ol')!);

    await act(async () => root.render(tree(undefined)));

    expect(before).toEqual(BLOCK_AT_SALT_0);
    expect(listed(container.querySelector('ol')!)).toEqual(BLOCK_AT_SALT_0);
  });

  it("leaves the caller's array (the query cache's) as it was", () => {
    const items = [...ITEMS];
    seededShuffle(items, 7);
    expect(items).toEqual(ITEMS);
  });

  // The server render carries only a block's first items (`firstRowsOfCollectionBlock`); once the
  // browser has the whole block, those items must keep their places at its front.
  it('orders any subset of a block as the whole block orders those items', () => {
    const whole = Array.from({ length: 100 }, (_, i) => ({ id: 7001 + i * 13 }));
    for (const seed of [0, 42, 1000, 424242 + 1000, -5]) {
      const order = ids(seededShuffle(whole, seed));
      // Every third item, and the first fourteen the whole block shows.
      for (const subset of [
        whole.filter((_, i) => i % 3 === 0),
        whole.filter((item) => order.slice(0, 14).includes(item.id)),
      ]) {
        const kept = new Set(ids(subset));
        expect(ids(seededShuffle(subset, seed))).toEqual(order.filter((id) => kept.has(id)));
      }
    }
  });
});
