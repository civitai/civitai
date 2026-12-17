import type { ReactNode } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  LOADABLE_IMAGE_DATA_URI,
  nextLayout,
  PHONE_VIEWPORT,
  renderAtViewport,
} from '../../../test/geometry-setup';
import type * as BrowsingLevelProvider from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type * as RoutedDialogLinkModule from '~/components/Dialog/RoutedDialogLink';
import type * as HiddenPreferences from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import type * as Trpc from '~/utils/trpc';

const server = vi.hoisted(() => ({ rising: [] as number[] }));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => ({ music: true }),
}));
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowsingLevelProvider>()),
  useBrowsingLevelDebounced: () => 1,
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof Trpc>();
  const { withSongCoversStub } = await import('../MusicPlayer/__tests__/song-covers-trpc-stub');
  const stubbed = withSongCoversStub(actual.trpc);
  const getRisingSongs = { useQuery: () => ({ data: server.rising }) };
  // One page per id list, so a re-render gets the same page back as React Query would.
  const pages = new Map<string, { items: ImagesInfiniteModel[] }>();
  const getInfinite = {
    useQuery: (filters: { ids?: number[] }) => {
      const key = (filters.ids ?? []).join(',');
      if (!pages.has(key)) pages.set(key, { items: (filters.ids ?? []).map((id) => song(id)) });
      return { data: pages.get(key), isLoading: false };
    },
  };
  const trpc = new Proxy(stubbed, {
    get: (target, key) =>
      key === 'image'
        ? { ...Reflect.get(target, key), getRisingSongs, getInfinite }
        : Reflect.get(target, key),
  });
  return { ...actual, trpc };
});
// The viewer's hidden preferences have their own tests; here nothing is hidden.
vi.mock('~/components/HiddenPreferences/useApplyHiddenPreferences', async (importOriginal) => ({
  ...(await importOriginal<typeof HiddenPreferences>()),
  useApplyHiddenPreferences: ({ data }: { data?: unknown[] }) => ({
    items: data ?? [],
    loadingPreferences: false,
    hiddenCount: 0,
  }),
}));
vi.mock('~/components/Image/Providers/ImagesProvider', () => ({
  ImagesProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useImagesContext: () => ({ getImages: () => [] }),
}));
vi.mock('~/components/Dialog/RoutedDialogLink', async (importOriginal) => ({
  ...(await importOriginal<typeof RoutedDialogLinkModule>()),
  RoutedDialogLink: ({ children, className }: { children: ReactNode; className?: string }) => (
    <a href="#song" className={className}>
      {children}
    </a>
  ),
}));

import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { RisingSection } from '~/components/Music/MusicLandingSections';
import { songCovers } from '~/components/MusicPlayer/__tests__/song-covers-trpc-stub';

function song(id: number) {
  return {
    id,
    url: `song-${id}.mp3`,
    type: 'audio',
    metadata: { title: `Song ${id}`, duration: 185 },
    user: { id: 100 + id, username: `artist${id}` },
    stats: {},
  } as unknown as ImagesInfiniteModel;
}

const allTiles = () =>
  [...document.querySelectorAll('a[href="#song"]')].map((link) => link.parentElement!);
// The tiles laid out at this width (past the fourth, a phone shows none).
const tiles = () => allTiles().filter((tile) => tile.getBoundingClientRect().width > 0);
const titleOf = (tile: Element) =>
  [...tile.querySelectorAll('span')].find((span) => span.textContent?.startsWith('Song '))!;
const box = (el: Element) => {
  const r = el.getBoundingClientRect();
  return { w: Math.round(r.width), h: Math.round(r.height) };
};

/**
 * Every point of the grid lies in a tile or in a gap beside one: a missing tile leaves an area
 * farther than a gap from every tile.
 */
function expectNoEmptyCells(gap: number) {
  const cells = tiles();
  const grid = cells[0].parentElement!.getBoundingClientRect();
  const rects = cells.map((cell) => cell.getBoundingClientRect());
  for (const r of rects) {
    expect(r.left).toBeGreaterThanOrEqual(grid.left - 1);
    expect(r.right).toBeLessThanOrEqual(grid.right + 1);
  }
  const holes: string[] = [];
  for (let x = grid.left + 2; x < grid.right; x += 8)
    for (let y = grid.top + 2; y < grid.bottom; y += 8)
      if (
        !rects.some(
          (r) => x >= r.left - gap && x <= r.right + gap && y >= r.top - gap && y <= r.bottom + gap
        )
      )
        holes.push(`${Math.round(x - grid.left)},${Math.round(y - grid.top)}`);
  expect(holes).toEqual([]);
}

const DESKTOP = { width: 1440, height: 900 };
// The 1440 page's content width, as Pencil `CnGl0`.
const DesktopContent = () => (
  <div style={{ width: 1360 }}>
    <RisingSection />
  </div>
);
// The 390 page's content width, as Pencil `hiEzh` (16px padding each side).
const PhoneContent = () => (
  <div style={{ width: 358 }}>
    <RisingSection />
  </div>
);

describe.each([1, 2, 3, 4, 5, 7])('Rising this week with %i songs', (count) => {
  test('fills the mosaic at 1440 with no empty cell', async () => {
    server.rising = Array.from({ length: count }, (_, i) => i + 1);
    await renderAtViewport(
      <SignedOutSessionProvider>
        <DesktopContent />
      </SignedOutSessionProvider>,
      DESKTOP
    );
    await vi.waitFor(() => expect(tiles()).toHaveLength(count));
    expectNoEmptyCells(20);
    // The large tile spans both 210px rows.
    expect(box(tiles()[0]).h).toBe(440);
  });

  test('fills the grid at 390 with no empty cell', async () => {
    server.rising = Array.from({ length: count }, (_, i) => i + 1);
    await renderAtViewport(
      <SignedOutSessionProvider>
        <PhoneContent />
      </SignedOutSessionProvider>,
      PHONE_VIEWPORT
    );
    await vi.waitFor(() => expect(tiles()).toHaveLength(Math.min(count, 4)));
    expectNoEmptyCells(8);
    // Square large tile, as Pencil `P5rvz`'s 176px one; nothing overflows into a scrollbar.
    const large = box(tiles()[0]);
    expect(large.w).toBe(large.h);
    expect(large.w).toBeGreaterThanOrEqual(174);
    expect(large.w).toBeLessThanOrEqual(178);
    const grid = tiles()[0].parentElement!;
    expect(grid.scrollWidth).toBeLessThanOrEqual(grid.clientWidth);
    expect(grid.scrollHeight).toBeLessThanOrEqual(grid.clientHeight);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(PHONE_VIEWPORT.width);
  });
});

test('at 390 with 4 or more songs the mosaic follows Pencil `P5rvz`: large, two square smalls, a wide one under them', async () => {
  server.rising = [1, 2, 3, 4, 5, 6, 7];
  await renderAtViewport(
    <SignedOutSessionProvider>
      <PhoneContent />
    </SignedOutSessionProvider>,
    PHONE_VIEWPORT
  );
  await vi.waitFor(() => expect(tiles()).toHaveLength(4));
  const [large, a, b, wide] = tiles().map((tile) => tile.getBoundingClientRect());
  for (const small of [a, b]) {
    expect(Math.round(small.width)).toBe(Math.round(small.height));
    expect(Math.round(small.height)).toBeGreaterThanOrEqual(83);
    expect(Math.round(small.height)).toBeLessThanOrEqual(85);
  }
  expect(Math.round(a.top)).toBe(Math.round(b.top));
  expect(Math.round(wide.left)).toBe(Math.round(a.left));
  expect(Math.round(wide.right)).toBe(Math.round(b.right));
  expect(Math.round(wide.bottom)).toBe(Math.round(large.bottom));
  // Small tiles are cover only; the large one keeps its title at 15px; small discs are 40px.
  const [largeTile, ...small] = tiles();
  for (const tile of small) {
    expect(titleOf(tile).getBoundingClientRect().height).toBe(0);
    expect(box(tile.querySelector('button')!)).toEqual({ w: 40, h: 40 });
  }
  expect(getComputedStyle(titleOf(largeTile)).fontSize).toBe('15px');
});

test('a lone tile at 1440 is no wider than the large tile', async () => {
  server.rising = [1];
  await renderAtViewport(
    <SignedOutSessionProvider>
      <RisingSection />
    </SignedOutSessionProvider>,
    DESKTOP
  );
  await vi.waitFor(() => expect(tiles()).toHaveLength(1));
  expect(box(tiles()[0])).toEqual({ w: 440, h: 440 });
});

test('with 7 songs at 1440 the small tiles follow Pencil `CnGl0`: wide/narrow/mid over narrow/wide/mid', async () => {
  server.rising = [1, 2, 3, 4, 5, 6, 7];
  await renderAtViewport(
    <SignedOutSessionProvider>
      <RisingSection />
    </SignedOutSessionProvider>,
    DESKTOP
  );
  await vi.waitFor(() => expect(tiles()).toHaveLength(7));
  const [, ...small] = tiles().map((tile) => Math.round(tile.getBoundingClientRect().width));
  const [wide, narrow, mid] = small;
  expect(small).toEqual([wide, narrow, mid, narrow, wide, mid]);
  expect(wide).toBeGreaterThan(mid);
  expect(mid).toBeGreaterThan(narrow);
});

test('a cover fills a wide small tile, past the width its image was requested at', async () => {
  server.rising = [1, 2, 3];
  songCovers.reset();
  // The cover must really load: SongArt swaps a cover that fails for the placeholder (#10273), and
  // a plain path such as `cover-2` 404s on the test server, removing the <img> ~15 ms after mount.
  // A blob: URL loads locally and getEdgeUrl passes it through; a data: URI it would rewrite.
  const coverUrl = URL.createObjectURL(await (await fetch(LOADABLE_IMAGE_DATA_URI)).blob());
  songCovers.served = [1, 2, 3].map((songId) => ({
    songId,
    id: 1000 + songId,
    url: coverUrl,
    hash: null,
    nsfwLevel: 1,
  }));
  await renderAtViewport(
    <SignedOutSessionProvider>
      <RisingSection />
    </SignedOutSessionProvider>,
    DESKTOP
  );
  const cover = () => tiles()[1].querySelector('img');
  await vi.waitFor(() =>
    expect(cover()?.naturalWidth ?? 0, 'loaded cover width').toBeGreaterThan(0)
  );
  const tile = tiles()[1].getBoundingClientRect();
  const img = cover()!.getBoundingClientRect();
  expect(tile.width).toBeGreaterThan(760);
  expect(img.width).toBeCloseTo(tile.width, 0);
  songCovers.reset();
  URL.revokeObjectURL(coverUrl);
});

test('on a wide display the 7-song mosaic scales up with its tiles keeping their 1440 shapes', async () => {
  server.rising = [1, 2, 3, 4, 5, 6, 7];
  await renderAtViewport(
    <SignedOutSessionProvider>
      <RisingSection />
    </SignedOutSessionProvider>,
    DESKTOP
  );
  await vi.waitFor(() => expect(tiles()).toHaveLength(7));
  const shapes = () =>
    tiles().map((tile) => {
      const r = tile.getBoundingClientRect();
      return { ratio: r.width / r.height, height: r.height };
    });
  const design = shapes();
  await page.viewport(2560, 1440);
  await nextLayout();
  const wide = shapes();
  // The rows grow with the width, so a cover is not stretched across a short row.
  expect(wide[1].height).toBeGreaterThan(design[1].height * 1.5);
  // Within 10%: the 20px gaps do not scale; a fixed row height would double the wide ratios.
  wide.forEach(({ ratio }, i) => expect(Math.abs(ratio / design[i].ratio - 1)).toBeLessThan(0.1));
});

test('below the design width the 7-song mosaic keeps its 210px rows', async () => {
  server.rising = [1, 2, 3, 4, 5, 6, 7];
  await renderAtViewport(
    <SignedOutSessionProvider>
      <RisingSection />
    </SignedOutSessionProvider>,
    { width: 1024, height: 900 }
  );
  await vi.waitFor(() => expect(tiles()).toHaveLength(7));
  expect(tiles().map((tile) => box(tile).h)).toEqual([440, 210, 210, 210, 210, 210, 210]);
});
