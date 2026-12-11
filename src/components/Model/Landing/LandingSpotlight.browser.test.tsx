import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import type { LandingSpotlightItem } from '~/server/schema/landing-spotlight.schema';

import { renderWithProviders } from '../../../../test/component-setup';
import {
  LandingSpotlight,
  SPOTLIGHT_ADVANCE_MS,
} from '~/components/Model/Landing/LandingSpotlight';
import { Context, createContentSettingsStore } from '~/providers/BrowserSettingsProvider';

type Cdp = { send: (method: string, params?: object) => Promise<unknown> };
const client = () => cdp() as unknown as Cdp;

function makeItem(id: number, overrides: Partial<LandingSpotlightItem> = {}): LandingSpotlightItem {
  return {
    id,
    title: `Spotlight ${id}`,
    hook: `Hook ${id}`,
    isLaunch: false,
    model: { id: 100 + id, name: `Model ${id}`, type: 'LORA' },
    modelVersionId: 200 + id,
    article: null,
    cover: {
      id: 300 + id,
      url: `cover-${id}`,
      type: 'image',
      nsfwLevel: 1,
      width: 512,
      height: 512,
      hash: null,
      metadata: null,
    },
    ...overrides,
  };
}

const settings = createContentSettingsStore({ autoplayGifs: false } as Parameters<
  typeof createContentSettingsStore
>[0]);

const spotlight = (items: LandingSpotlightItem[]) => (
  <Context.Provider value={settings}>
    <LandingSpotlight items={items} canGenerate />
  </Context.Provider>
);
const show = (items: LandingSpotlightItem[]) => renderWithProviders(spotlight(items));

const heroTitle = () =>
  document.querySelector('[data-testid="spotlight-hero"] h3')?.textContent ?? null;
const tick = (ms = SPOTLIGHT_ADVANCE_MS) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
  });

beforeEach(async () => {
  await page.viewport(390, 844);
  // The hero pauses for good on pointerenter, and CI runs other files in this browser first: a
  // pointer they left where the hero renders would pause it. Park it in a corner the hero misses.
  await client().send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 389, y: 843 });
});

afterEach(async () => {
  vi.useRealTimers();
  await client().send('Emulation.setEmulatedMedia', { features: [] });
});

describe('LandingSpotlight', () => {
  test('renders nothing without items, and the hero with one', async () => {
    const empty = await show([]);
    expect(empty.container.querySelector('section')).toBeNull();
    await empty.rerender(spotlight([makeItem(1)]));
    await expect.element(page.getByRole('heading', { name: 'Spotlight 1' })).toBeVisible();
  });

  test('on a phone the hero advances on the timer and stops once a thumbnail is tapped', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await show([makeItem(1), makeItem(2), makeItem(3)]);
    await act(async () => undefined);
    expect(heroTitle()).toBe('Spotlight 1');

    await tick();
    expect(heroTitle()).toBe('Spotlight 2');
    await tick();
    expect(heroTitle()).toBe('Spotlight 3');
    // Wraps to the first.
    await tick();
    expect(heroTitle()).toBe('Spotlight 1');

    const thumb = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Show Spotlight 3"]'
    );
    await act(async () => thumb?.click());
    expect(heroTitle()).toBe('Spotlight 3');
    expect(thumb?.getAttribute('aria-pressed')).toBe('true');

    await tick(SPOTLIGHT_ADVANCE_MS * 3);
    expect(heroTitle()).toBe('Spotlight 3');
  });

  test('does not advance under prefers-reduced-motion', async () => {
    await client().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await show([makeItem(1), makeItem(2)]);
    await act(async () => undefined);

    await tick(SPOTLIGHT_ADVANCE_MS * 2);
    expect(heroTitle()).toBe('Spotlight 1');
  });

  test('"Open in generator" shows only with a model version', async () => {
    const withVersion = await show([makeItem(1)]);
    await expect.element(page.getByRole('button', { name: 'Open in generator' })).toBeVisible();
    await expect
      .element(page.getByRole('link', { name: 'View model' }))
      .toHaveAttribute('href', '/models/101');
    await withVersion.rerender(spotlight([makeItem(1, { modelVersionId: null })]));
    await expect.element(page.getByRole('link', { name: 'View model' })).toBeVisible();
    expect(page.getByRole('button', { name: 'Open in generator' }).query()).toBeNull();
  });

  test('"New launch" pill only when isLaunch, and "Read the launch" links the article', async () => {
    const launch = await show([
      makeItem(1, { isLaunch: true, article: { id: 9, title: 'Launch' } }),
    ]);
    await expect.element(page.getByText('New launch')).toBeVisible();
    await expect
      .element(page.getByRole('link', { name: 'Read the launch' }))
      .toHaveAttribute('href', '/articles/9');
    await launch.rerender(spotlight([makeItem(1)]));
    await expect.element(page.getByRole('heading', { name: 'Spotlight 1' })).toBeVisible();
    expect(page.getByText('New launch').query()).toBeNull();
    expect(page.getByRole('link', { name: 'Read the launch' }).query()).toBeNull();
  });

  const heroGrid = () =>
    document.querySelector<HTMLElement>('[data-testid="spotlight-hero"]')!.parentElement!;

  // Cells left empty inside the columns the tiles use: the used tracks times the rows, less what
  // the tiles fill. Columns past the last tile stay empty by design.
  const holes = (count: number) => {
    const grid = heroGrid();
    const style = getComputedStyle(grid);
    const columns = style.gridTemplateColumns.split(' ').filter(Boolean).map(parseFloat);
    const rows = style.gridTemplateRows.split(' ').filter(Boolean).length;
    const left = grid.getBoundingClientRect().left;
    const right = Math.max(...[...grid.children].map((c) => c.getBoundingClientRect().right));
    let edge = left;
    const used = columns.filter((width) => {
      const inside = edge < right - 1;
      edge += width + parseFloat(style.columnGap);
      return inside;
    }).length;
    const span = (value: string) => Number(/^span (\d+)$/.exec(value)?.[1] ?? 1);
    const occupied = [...grid.children].reduce((sum, child) => {
      const { gridColumnEnd, gridRowEnd } = getComputedStyle(child);
      return sum + span(gridColumnEnd) * span(gridRowEnd);
    }, 0);
    expect(grid.children).toHaveLength(count);
    return used * rows - occupied;
  };

  const sizes = () => {
    const [hero, ...tiles] = [...heroGrid().children].map((c) => c.getBoundingClientRect());
    return {
      hero: Math.round(hero.width),
      tile: tiles.length ? Math.round(tiles.at(-1)!.width) : null,
    };
  };

  test.each([1, 2, 3, 4, 6, 7])(
    'on desktop %i items leave no hole beside the hero',
    async (count) => {
      await page.viewport(1280, 900);
      await show(Array.from({ length: count }, (_, i) => makeItem(i + 1)));
      await expect.element(page.getByRole('heading', { name: 'Spotlight 1' })).toBeVisible();

      expect(holes(count)).toBe((count - 1) % 2);
      for (const cell of [...heroGrid().children].slice(1)) {
        const { width, height } = cell.getBoundingClientRect();
        expect(Math.round(height)).toBe(Math.round(width));
      }
    }
  );

  test('on desktop the tiles are the same size whatever the count', async () => {
    await page.viewport(1280, 900);
    const items = (count: number) => Array.from({ length: count }, (_, i) => makeItem(i + 1));
    const screen = await show(items(7));
    await expect.element(page.getByRole('heading', { name: 'Spotlight 1' })).toBeVisible();
    const full = sizes();
    for (const count of [1, 2, 4]) {
      await screen.rerender(spotlight(items(count)));
      await vi.waitFor(() => expect(heroGrid().children).toHaveLength(count));
      const { hero, tile } = sizes();
      expect(hero).toBe(full.hero);
      if (tile !== null) expect(tile).toBe(full.tile);
    }
  });

  test.each([2, 4, 7])('on desktop each of %i items fills its grid cell', async (count) => {
    await page.viewport(1280, 900);
    await show(Array.from({ length: count }, (_, i) => makeItem(i + 1)));
    await expect.element(page.getByRole('heading', { name: 'Spotlight 1' })).toBeVisible();

    const grid = document.querySelector<HTMLElement>('[data-testid="spotlight-hero"]')!
      .parentElement!;
    for (const cell of [...grid.children]) {
      const tile = cell.firstElementChild!.getBoundingClientRect();
      const box = cell.getBoundingClientRect();
      expect(tile.height).toBeGreaterThan(0);
      expect(Math.round(tile.height)).toBe(Math.round(box.height));
    }
  });

  test('on desktop 7 items keep the hero beside a 3x2 grid', async () => {
    await page.viewport(1280, 900);
    await show(Array.from({ length: 7 }, (_, i) => makeItem(i + 1)));
    await expect.element(page.getByRole('heading', { name: 'Spotlight 1' })).toBeVisible();

    const grid = document.querySelector<HTMLElement>('[data-testid="spotlight-hero"]')!
      .parentElement!;
    expect(getComputedStyle(grid).gridTemplateColumns.split(' ')).toHaveLength(5);
  });

  test('on a wide screen the hero stops growing at 1664px, centred', async () => {
    await page.viewport(2560, 1440);
    await show(Array.from({ length: 7 }, (_, i) => makeItem(i + 1)));
    await expect.element(page.getByRole('heading', { name: 'Spotlight 1' })).toBeVisible();

    const section = page.getByRole('region', { name: 'Featured' }).element();
    const box = section.getBoundingClientRect();
    const parent = section.parentElement!.getBoundingClientRect();
    expect(parent.width).toBeGreaterThan(1664);
    expect(Math.round(box.width)).toBe(1664);
    expect(Math.round(box.left - parent.left)).toBe(Math.round(parent.right - box.right));
    const tile = document
      .querySelector<HTMLElement>('[data-testid="spotlight-hero"]')!
      .nextElementSibling!.getBoundingClientRect();
    expect(Math.round(tile.height)).toBe(Math.round(tile.width));
  });

  test('a video cover fills the hero tile', async () => {
    await page.viewport(1280, 900);
    await show([
      makeItem(1, {
        cover: {
          ...makeItem(1).cover,
          type: 'video',
          width: 1920,
          height: 1080,
          metadata: { duration: 5 },
        },
      }),
      makeItem(2),
    ]);
    await expect.element(page.getByRole('heading', { name: 'Spotlight 1' })).toBeVisible();

    const hero = document.querySelector<HTMLElement>('[data-testid="spotlight-hero"]')!;
    const video = hero.querySelector('video')!;
    const tile = hero.getBoundingClientRect();
    const box = video.getBoundingClientRect();
    expect(Math.round(box.width)).toBe(Math.round(tile.width));
    expect(Math.round(box.height)).toBe(Math.round(tile.height));
    expect(getComputedStyle(video).objectFit).toBe('cover');
  });

  test.each([
    [90, true],
    [5, false],
  ])('a %is video cover starts from a later frame: %s', async (duration, skips) => {
    await show([
      makeItem(1, {
        cover: {
          ...makeItem(1).cover,
          type: 'video',
          metadata: { width: 512, height: 512, duration, thumbnailFrame: 4 },
        },
      }),
    ]);
    await expect.element(page.getByRole('heading', { name: 'Spotlight 1' })).toBeVisible();

    const video = document.querySelector('[data-testid="spotlight-hero"] video')!;
    expect(video.getAttribute('poster')?.includes('skip=4') ?? false).toBe(skips);
  });

  test('titles and hooks render as text, never HTML', async () => {
    await show([makeItem(1, { title: '<b>Bold</b>', hook: '<img src=x onerror=alert(1)>' })]);
    await expect.element(page.getByRole('heading', { name: '<b>Bold</b>' })).toBeVisible();
    expect(document.querySelector('[data-testid="spotlight-hero"] b')).toBeNull();
  });
});
