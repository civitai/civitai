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
// The hero schedules each advance in an effect after the previous one renders. On a loaded machine
// that effect can run after the next advance, which then finds no timer and loses a slide, so each
// tick first waits (on real animation frames) for the timer to exist.
async function tick(ms = SPOTLIGHT_ADVANCE_MS) {
  for (let frame = 0; frame < 60 && vi.getTimerCount() === 0; frame++)
    await new Promise((resolve) => requestAnimationFrame(resolve));
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(async () => {
  await page.viewport(390, 844);
  // The hero reads its compact layout from matchMedia at render; wait until the viewport applies,
  // or the layout arrives later through a change event and the timer starts a tick late.
  await vi.waitFor(() => expect(window.matchMedia('(max-width: 1023px)').matches).toBe(true));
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

  test('titles and hooks render as text, never HTML', async () => {
    await show([makeItem(1, { title: '<b>Bold</b>', hook: '<img src=x onerror=alert(1)>' })]);
    await expect.element(page.getByRole('heading', { name: '<b>Bold</b>' })).toBeVisible();
    expect(document.querySelector('[data-testid="spotlight-hero"] b')).toBeNull();
  });
});
