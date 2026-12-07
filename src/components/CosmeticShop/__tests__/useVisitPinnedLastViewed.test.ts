// @vitest-environment happy-dom
import fs from 'fs';
import path from 'path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { useVisitPinnedLastViewed } from '~/components/CosmeticShop/useVisitPinnedLastViewed';

/**
 * The shop marks an item NEW when it was added after the viewer's `cosmeticStoreLastViewed`. The
 * shop page then moves that value to now, and the settings mutation writes it into the shared
 * cache before the server answers (`live` below). The tag has to survive the rest of that visit
 * and be gone on the next one.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OLD = new Date('2026-12-01T00:00:00Z');
const NOW = new Date('2026-12-07T00:00:00Z');
const roots: Root[] = [];
const seen = new Map<string, unknown>();

function mount(id: string, live: Date, startsVisit = false) {
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  // One component type, new props: a fresh type per render would remount and drop the pin.
  function Probe({ value }: { value: Date }) {
    seen.set(id, useVisitPinnedLastViewed(value, { startsVisit, ready: true }));
    return null;
  }
  const render = (value: Date) => act(() => root.render(createElement(Probe, { value })));
  render(live);
  return { root, render };
}

afterEach(() => {
  act(() => roots.splice(0).forEach((r) => r.unmount()));
  seen.clear();
});

describe('useVisitPinnedLastViewed', () => {
  it('keeps the previous value for the whole visit, for items that mount after the write too', () => {
    const page = mount('page', OLD, true);
    const early = mount('early', OLD);
    page.render(NOW); // the optimistic write lands in the cache
    early.render(NOW);

    expect(seen.get('page')).toEqual(OLD);
    expect(seen.get('early')).toEqual(OLD);
    mount('late', NOW);
    expect(seen.get('late')).toEqual(OLD);
  });

  it('shows the moved value on the next visit', () => {
    const first = mount('page', OLD, true);
    first.render(NOW);
    act(() => first.root.unmount());

    mount('page2', NOW, true);
    mount('item', NOW);
    expect(seen.get('item')).toEqual(NOW);
  });

  it('reads the live value when no shop page is open', () => {
    mount('creator-shop-item', OLD);
    expect(seen.get('creator-shop-item')).toEqual(OLD);
  });
});

describe('the shop page', () => {
  it('starts the visit, so the pin exists for its items', () => {
    const page = fs.readFileSync(path.resolve(__dirname, '../../../pages/shop/index.tsx'), 'utf-8');
    expect(page).toMatch(/=\s*useShopLastViewed\(\{\s*startsVisit:\s*true\s*\}\)/);
  });
});
